# Security: who can see what

Spool is a gateway. Whoever runs it holds the keys, so it matters who runs it. This page says plainly what is
protected, from whom, and where you have to trust someone.

## The short version

| Who | What they can see |
|---|---|
| **Anyone on the internet** | Nothing in a private bucket. Files in a *public* bucket are plain TapeRelay files, readable by anyone who learns their hash. Share links are readable by anyone who has the link. |
| **TapeRelay server operators** (relay1–3) | Encrypted 1 MiB chunks, their sizes and when they were stored. Not file names, not contents. |
| **Whoever runs the Spool gateway** | Everything: it holds the master key, so it can decrypt every private bucket, and it keeps the file names, sizes and types. |

On the hosted gateway at **spoolhq.xyz, the operator is the Spool team**. If you store something there (including with
a free test key), you are trusting us the way you trust any hosted S3 service. If you don't want to, run Spool
yourself: then you hold the keys and nobody else can read your private buckets.

## How private buckets are encrypted

- Each object gets its own key: HKDF-SHA256 of the gateway's 32-byte master key and a fresh random 16-byte salt.
- Content is encrypted with AES-256-GCM in segments of 1 MiB − 16 bytes, so every encrypted segment is exactly one
  TapeRelay chunk. Each segment has its own nonce and authentication tag, and its index and an "is last" flag are
  authenticated, so segments can't be reordered, swapped or cut off without the read failing.
- Encryption happens in the gateway, **before** anything is sent to TapeRelay. It is not end-to-end: your app sends
  plaintext to the gateway over HTTPS, and the gateway encrypts it.

Code: [src/sealed.js](src/sealed.js).

## The catalog (file names and where the pieces are)

- File names, sizes, content types, bucket names and the list of TapeRelay pieces for each file live in the gateway's
  catalog.
- The catalog is backed up to TapeRelay about once a minute after changes, encrypted with AES-256-GCM under a key
  derived from the master key. A pointer signed with the circuit's developer key says which backup is the latest.
- With the master key and the developer key, `spool restore` rebuilds a gateway anywhere from those backups.

Code: [src/checkpoint.js](src/checkpoint.js).

## Keys and access

- S3 requests are checked with AWS Signature V4 (and V2 for presigned links), including chunk signatures on streamed
  uploads.
- **The public demo key is read-only.** It can't upload or delete, and it can't see test-key buckets at all.
- **Test keys** see only their own bucket, can't make links that last more than 24 hours, have a quota and expire
  after 7 days, when their bucket is emptied and removed. Their secrets are stored in the catalog, so they are inside
  the encrypted backups. Checks: [test/trials.py](test/trials.py).
- On the hosted gateway the master key and owner keys are environment variables on the host (Render).

## Things that are easy to get wrong

- **Deleting is not instant erasure.** Spool releases a file's pieces on TapeRelay, but TapeRelay servers keep
  released pieces for their retention period (at least 30 days) before removing them. They stay encrypted.
- **Share links can't be revoked.** A share link stores a separate copy in TapeRelay's own encrypted format, and its
  key is in the link after the `#`. Anyone with the link can open it. Deleting the file releases the copy, subject to
  the retention period above.
- **The upload rule is enforced by the gateway, and every decision is checkable.** Spool's upload rule is a public
  TapeOut circuit, and the gateway checks all 256 of its answers against the chain. That proves which rule the gateway
  follows, not that it can't ignore it: uploads go to TapeRelay's servers, not through a contract, so no contract can
  stop one. What stops quiet cheating is the decision log: every decision is written down with the 8 facts it used,
  chained by SHA-256 and copied to TapeRelay, every upload gets its entry as a receipt, and anyone can replay the log
  against the circuit on X Layer ([spoolhq.xyz/verify](https://spoolhq.xyz/verify) does it in your browser). The facts
  themselves (is the key expired, does it fit the quota) are worked out by the gateway.
- **Agent payments are collected on X Layer before the file is stored.** The agent signs a USD₮0 transfer
  (EIP-3009); the gateway checks it, then submits it to the USD₮0 contract from a small settler wallet that only pays
  gas. The USD₮0 goes straight from the payer to the circuit holder; the settler never holds it, and the holder's key
  is not on the server. If collecting fails, the file is not stored. The settler's key is on the server, so whoever
  gets it can spend its small OKB balance for gas, and nothing else. Payments from the wallet being paid are refused.

## Not done yet

- No independent security audit. Everything here was written and reviewed by the Spool team, with AI assistance.
- No end-to-end encryption where only you hold the key. That is the most important next step for the hosted service.
- One gateway instance: if it is down, files can't be read through it until it is back (they stay on TapeRelay).

## Reporting a problem

Open an issue on [GitHub](https://github.com/miracle352/spool/issues), or message
[@ThePythonBoy352](https://x.com/ThePythonBoy352) on X for anything you'd rather not post in public.
