# Spool

[![tests](https://github.com/miracle352/spool/actions/workflows/tests.yml/badge.svg)](https://github.com/miracle352/spool/actions/workflows/tests.yml)

**Any app that speaks S3 can store its files on TapeRelay, on X Layer, by changing one URL.**

**Live on X Layer mainnet:** [spoolhq.xyz](https://spoolhq.xyz) · [open the demo console](https://spoolhq.xyz/console?demo=1) · [docs](https://spoolhq.xyz/docs) · [proof on X Layer](https://spoolhq.xyz/verify)

The AWS CLI, rclone, restic, Cyberduck, boto3, the AWS SDKs for JavaScript, Go and Java, Nextcloud, Mastodon,
Strapi and countless backups all speak Amazon S3. Point one at Spool and its files are stored as TapeRelay files on
X Layer: chunked, SHA-256 addressed, copied to several independent operators and verified on every read. The app
doesn't need to know TapeOut exists.

```bash
export AWS_ENDPOINT_URL=http://localhost:9000   # Spool instead of AWS
aws s3 mb s3://backups
aws s3 sync ./photos s3://backups/photos         # now on TapeRelay
```

Built for the X Layer TapeOut Accelerate hackathon (OKX Build X Series).

## Why

TapeRelay launched in November 2026 and lifted TapeOut's file limit from 8.4 MB to about 1 PiB, with storage paid
in $BEM. Using it today means learning a new client library, circuits, developer keys, manifests, claims, replicas
and pointers. Decentralized storage networks like Storj reached developers through S3 compatibility, and Filebase built a business
on exactly that layer: developers already have the tools, the SDKs and the habits.

Spool gives TapeRelay that front door, and fixes the sharp edges an S3 user would otherwise fall into.

## What Spool handles for you

| TapeRelay behaviour | What a normal app would do | What Spool does |
|---|---|---|
| Public uploads can be read by anyone who has the hash | Assume buckets are private | Private buckets are encrypted (AES-256-GCM) before anything leaves the gateway. Ciphertext segments line up with TapeRelay's 1 MiB chunks, so byte-range reads stay cheap |
| Identical chunks are stored once per circuit, and `remove()` releases every chunk not listed in `keep` | Delete one file and silently break others that share content | Reference-counts every stored piece. A piece is released only when no object uses it ([reproduction](test/footgun-dedup-delete.mjs)) |
| Nodes don't copy data to each other; checking and repairing copies is left to the app | Never check | The keeper sweeps every server, re-claims or re-uploads missing pieces, and shows copy health per object |
| Files must be at least 1 byte | Upload an empty file and fail | Empty objects are kept in the catalog without a TapeRelay file |
| The app must remember every manifest hash | Keep a database | The catalog is encrypted, stored on TapeRelay, and pointed to by a signed `spool-catalog` pointer on your circuit. `spool restore` rebuilds a gateway from `config.json` alone |
| TapeRelay has no testnet | Spend real OKB to try anything | `spool dev` runs local TapeRelay-compatible nodes, so the official client libraries work end to end for free |
| An S3 link is only a download, and TapeRelay's player needs its own encrypted-file format | Build a viewer, or send a raw download link | One click in the console stores a copy in TapeRelay's encrypted-file format and gives a link that opens in TapeRelay's official player (`www.taperelay.com/f/…`). The file key sits after the `#`, so no server ever sees it. The copy is reference-counted and checked by the keeper like any other piece ([round-trip test](test/share-roundtrip.mjs)) |

## What Spool uses from TapeOut and X Layer

| | Used? | What for |
|---|---|---|
| TapeRelay | Yes | Every file lives on TapeRelay servers, claimed by circuit 1421.2.265 on X Layer |
| TapeOut circuits | Yes | The upload rule is a 19-gate circuit taped out on X Layer (circuit #6 on processor `0xda659f36172e644424d4c009bdcec23818f0a2f9`). The gateway checks all 256 of its answers before it trusts it |
| TapeKit | Yes | Reads the circuit's records and server list from X Layer for the [Verify page](https://spoolhq.xyz/verify), and works out what to write when publishing to DeWEB |
| DeWEB | Yes | The console is published on DeWEB at [1421-2-265.tapekit.org](https://1421-2-265.tapekit.org/), and any bucket can be published as a website from the console |
| TapeSend | No | Spool sends no messages. Share links open in TapeRelay's own player instead |
| TapeCode | No | The upload rule is taped out from Spool's console with the circuit holder's wallet |
| FabX | No | Spool doesn't take part in circuit design challenges or mining |

## Try it in one click

Open [spoolhq.xyz](https://spoolhq.xyz) and click **Get a free test key**. You get your own S3 keys and a private
bucket (100 MiB, 7 days) on circuit 1421.2.265: use it from the console or any S3 tool. Test keys can only see their
own bucket, can't make links longer than 24 hours, and are emptied and removed when they expire
([checks](test/trials.py)). Gateways you run yourself can turn this off with `SPOOL_TRIALS=off`.

## Quick start

Requires Node.js 22 or newer.

### Try it locally, no tokens needed

```bash
git clone <this repo> spool && cd spool && npm install
node src/cli.js dev            # Spool + 3 local TapeRelay devnodes
```

It prints an endpoint and keys. Open `http://localhost:9000/console` to browse buckets, upload files, watch copies
and stream video straight out of TapeRelay. Or use any S3 tool with the printed `AWS_*` variables.

### On X Layer mainnet

1. In the [TapeRelay console](https://www.taperelay.com/console/), open a circuit on X Layer (one-click setup,
   0.08 OKB plus a fraction of a cent of gas).
2. Create a developer key with the **objects**, **release** and **pointers** scopes.
3. Run Spool with it:

```bash
TAPERELAY_KEY=trk1_... node src/cli.js serve --backend taperelay
```

Keep `.spool/config.json` safe: it holds your S3 keys and the master key that encrypts private buckets.
With it and your developer key, `node src/cli.js restore --backend taperelay` brings everything back on a new
machine.

## Verify on X Layer

`GET /_spool/verify` (also the **On X Layer** card in the console) reads the circuit's records from X Layer with
TapeKit: who holds it, its container, and the server list the holder registered on chain (TapeRelay's discovery file,
SHA-256 checked). Every server the gateway stores on must be in that list. It's public chain data, so anyone can run
the check. Readable version with every X Layer address and OKLink links: [spoolhq.xyz/verify](https://spoolhq.xyz/verify)
(JSON for scripts: [/_spool/verify](https://spoolhq.xyz/_spool/verify)).

## The upload rule is a TapeOut circuit

Every upload is decided by one rule over 8 yes/no facts (owner key, test key, paid agent, key not expired, fits the
quota, right size, own bucket, uploads paused). The rule is a 19-gate NAND circuit ([src/policy.js](src/policy.js)),
taped out on X Layer from the console with the circuit holder's wallet: anyone can read it, and nobody can quietly
change who may write, quotas or what agents pay for. The gateway reads all 256 answers from the chain at startup and
allows an upload only when the circuit and the same rule in plain code agree; a circuit that answers differently, or
a different netlist, is refused ([checks](test/policy.mjs)). The live circuit and its answers are on
[spoolhq.xyz/verify](https://spoolhq.xyz/verify) and [/_spool/policy](https://spoolhq.xyz/_spool/policy).

Making a whole new TapeOut processor now costs 0.1 BEM through the factory, so the rule is taped out on an existing
public processor that sells NAND gates for OKB (about 0.002 OKB in total). The circuit and its NFT belong to the
circuit holder, and a taped-out netlist can't be changed by anyone.

## Publish to DeWEB

In the console, **Publish to DeWEB** turns the files in a bucket (or Spool's own console) into a website on X Layer
DeWEB at your circuit, e.g. `tape://1421.2.265.tape/`, opened through gateways like `https://1421-2-265.tapekit.org/`.
The gateway reads the chain with TapeKit and works out exactly which files are new or changed; your wallet signs the
transactions, so Spool never holds a private key. It turns the DeWEB name on if needed (no fee on X Layer today), never
touches TapeRelay's `.well-known/` discovery file, resumes where it stopped, and re-reads the chain afterwards to
confirm every byte. Gas only: publishing the 79 KB console is about 0.0004 OKB.

## For AI agents

**MCP.** `spool mcp` is an MCP server, so Claude or any MCP client can keep files on TapeRelay:

```json
{ "mcpServers": { "spool": {
  "command": "npx",
  "args": ["-y", "github:miracle352/spool", "mcp"],
  "env": { "SPOOL_ENDPOINT": "https://spoolhq.xyz", "SPOOL_ACCESS_KEY": "…", "SPOOL_SECRET_KEY": "…" }
} } }
```

Tools: `list_buckets`, `list_files`, `read_file`, `save_file`, `delete_file`, `share_link`, `storage_status`.
Smoke test: `node test/mcp-smoke.mjs` against a running gateway.

**x402.** Set `SPOOL_X402_PAYTO=0x…` and agents with no keys can upload into the `agents` bucket by paying in USD₮0 on
X Layer. An unpaid `PUT` gets `402 Payment Required` with a price (default 0.01 USDT0 per MiB, minimum 0.001). The
agent signs an EIP-3009 `transferWithAuthorization` and retries with `X-PAYMENT`. Spool checks the EIP-712 signature
against USD₮0's on-chain domain, the amount, payee, time window, that the nonce is unused on chain and that the payer
holds the funds, then stores the file. With `OKX_API_KEY`/`OKX_API_SECRET`/`OKX_API_PASSPHRASE` set, payments are
settled through OKX's x402 facilitator; without them, verified payments are recorded in `x402-receipts.jsonl`.
Try it: `node examples/x402-agent.mjs http://localhost:9000 ./file.png`.

## How it works

```
 S3 client ──SigV4──▶ Spool gateway ──────────────▶ TapeRelay servers (X Layer)
 (aws, rclone,        ├ S3 API: buckets, objects,     relay1  relay2  relay3 ...
  boto3, SDKs)        │  multipart, ranges, presign    each holds every piece,
                      ├ seal: AES-256-GCM per 1 MiB    claimed by your circuit
                      ├ catalog: key → manifest hash
                      │  + reference counts            signed pointer
                      ├ keeper: check + repair copies  "spool-catalog" ──▶ encrypted
                      └ checkpoints ───────────────────────────────────────▶ catalog copy
```

- **S3 API**: SigV4 header and presigned auth (and SigV2 for older tools), streaming `aws-chunked` uploads with
  chunk signatures and trailing checksums, CRC32/SHA-256/MD5 checks, ranges, conditional reads, multipart uploads,
  server-side copy (zero-copy within the same encryption mode), ListObjects v1/v2, batch delete.
- **TapeRelay**: uses `@taperelay/client` and `@tapestore/client` (pinned to `0.1.0-test.132`). Every object is a
  TapeRelay public file (of ciphertext, for private buckets) stored on all servers in your developer key.
- **Console**: a single page served by the gateway at `/console`. It signs its own S3 requests in the browser with
  your keys, so it uses exactly the API your tools use.

## Compatibility, tested

`test/compat_boto3.py` runs 20 checks with the real AWS SDK for Python: buckets, metadata, empty objects, objects
across chunk and segment boundaries, private and public buckets, ranges and 416s, list v1/v2 pagination with
delimiters, unicode keys, copy, cross-mode copy, safe delete of deduplicated content, multipart, abort, managed
transfers, presigned GET/PUT, bad signatures, batch delete. All pass against the local store, one devnode and three
devnodes. The AWS CLI's `mb`, `sync` (both directions, re-sync is a no-op), `cp` of a 30 MB file (multipart),
`mv`, `rm --recursive` and `rb` pass too.

`npm test` runs every suite below against a fresh local gateway. GitHub runs it on every push (badge at the top).

```bash
node src/cli.js dev --port 9000 &
python3 test/compat_boto3.py http://localhost:9000 <access key> <secret key>
node test/share-roundtrip.mjs      # share links open with the official TapeRelay client
python3 test/trials.py http://localhost:9000 <access key> <secret key>  # test keys stay in their own bucket
node test/footgun-dedup-delete.mjs # the TapeRelay delete bug Spool prevents
node test/policy.mjs               # the upload rule circuit agrees with the rule on all 256 inputs
```

### Stress test from your own computer

`scripts/stress.mjs` runs the tools people actually use against a live gateway: a 100 MB multipart upload and
byte-for-byte download, a 200-file folder sync (re-sync, changes, `--delete`, download and compare), a presigned
link, and rclone and restic if they're installed. It prints a pass/fail summary with speeds and cleans up after
itself. Works on Windows, macOS and Linux.

```powershell
$env:AWS_ACCESS_KEY_ID="<access key>"; $env:AWS_SECRET_ACCESS_KEY="<secret key>"
node scripts/stress.mjs            # options: --endpoint, --big 100, --files 200, --keep
```

### Uploading from cloud servers to spoolhq.xyz

The hosted gateway sits behind Render's Cloudflare, which refuses one specific upload style from datacenter IPs:
`x-amz-content-sha256: STREAMING-UNSIGNED-PAYLOAD-TRAILER`, the default in AWS SDKs since 2025. Spool itself accepts it.
From a server or an agent, turn it off with one setting:

```bash
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required   # AWS CLI, boto3 and most SDKs read this
```

In boto3 that's `Config(request_checksum_calculation="when_required")`; in the JavaScript SDK,
`requestChecksumCalculation: "WHEN_REQUIRED"`. Spool's MCP server and the x402 example already avoid it.

## Available today, and what's next

**Today:**
- Self-hosting, free and open source: `spool serve` on your own circuit, with your own keys.
- The hosted gateway at spoolhq.xyz, running on circuit 1421.2.265 on X Layer mainnet, with the console (also on DeWEB),
  a read-only demo and one-click test keys (100 MiB for 7 days).
- MCP for agents, and x402 uploads paid in USD₮0. Payments are verified on X Layer but **not yet collected** on the
  hosted gateway (no facilitator keys yet), so no funds move today.

**Next, after the hackathon:**
- Paid hosted accounts: permanent keys and buckets, billed per GB-month in USDT on X Layer.
- End-to-end encryption, where only you hold the key and the gateway sees ciphertext.
- Collecting x402 payments (OKX facilitator, or settling on chain directly).
- More than one gateway instance, and gateways run by other operators on their own circuits.

Who can see what, and where you have to trust the operator: [SECURITY.md](SECURITY.md).

## Limits

- TapeRelay is in its test period (client 0.x). Spool pins the client version and keeps all TapeRelay calls in one
  backend file.
- The five official TapeRelay servers are all run by the TapeOut team; third-party operators aren't open yet.
- Official servers keep unreferenced objects for 30 days and paid storage packages have fixed terms. Spool keeps
  pieces claimed, but a lapsed package still needs renewing in the TapeRelay console.
- Not supported yet: versioning, object lock, ACLs beyond private/public, lifecycle rules, website hosting.
- A hosted gateway holds your developer key and the master key, so its operator can read private buckets (see
  [SECURITY.md](SECURITY.md)). The developer key can't move funds and can be revoked any time; running `spool`
  yourself keeps both on your own machine.

## License

MIT
