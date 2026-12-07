# Spool

[![tests](https://github.com/miracle352/spool/actions/workflows/tests.yml/badge.svg)](https://github.com/miracle352/spool/actions/workflows/tests.yml)

**Any app that speaks S3 can store its files on TapeRelay, on X Layer, by changing one URL.**

[spoolhq.xyz](https://spoolhq.xyz) · [demo video (2:31)](https://youtu.be/ldtfBqm1wws) · [live demo](https://spoolhq.xyz/console?demo=1) · [docs](https://spoolhq.xyz/docs) · [proof on X Layer](https://spoolhq.xyz/verify) · [security](SECURITY.md)

The AWS CLI, rclone, restic, Cyberduck, boto3, the AWS SDKs, Nextcloud, Mastodon, Strapi and countless backup tools
all speak Amazon S3. Point one at Spool and its files are stored as TapeRelay files on X Layer mainnet: chunked,
SHA-256 addressed, copied to several servers and checked on every read. The app doesn't need to know TapeOut exists.

![The Spool console: a file stored on three TapeRelay servers, checked against X Layer](docs/img/console.png)

Built for the X Layer TapeOut Accelerate hackathon (OKX Build X Series).

## For judges

Start with [a free account](https://spoolhq.xyz/console?signup=1) (2 GB, no email, no wallet), or the [read-only demo](https://spoolhq.xyz/console?demo=1).
Everything below is live on X Layer mainnet and can be checked without trusting us.

| Criterion | What Spool brings | Check it |
|---|---|---|
| **User value and commercial potential** | OpenYouTape merged Spool as its optional upload route on Dec 7 ([PR #1](https://github.com/xiaozhanyangx/OpenYouTape/pull/1)). Every app that already saves files to Amazon S3 can store them on TapeRelay by changing one URL: the AWS CLI, rclone, restic, Cyberduck, the AWS SDKs. Storj and Filebase built businesses on this same S3 layer. Revenue: self-serve hosted accounts (2 GB free, then $0.06 per GB-month charged hourly from a balance topped up in USD₮0 on X Layer), and AI agents paying per upload | [Who it's for](#who-its-for) · [the first real agent payment](https://www.oklink.com/xlayer/tx/0x1f836196e539d9ace74cffc91021747a873d2af75aeab4d54b76273a43135c60) |
| **Innovation** | The only S3 front door for TapeRelay. Fixes TapeRelay's shared-piece delete bug. Who may upload is decided by a rule taped out as a circuit on X Layer, and every decision Spool makes can be replayed against it in your browser. Agents with no account pay a tenth of a cent with x402, collected on X Layer before the file is stored | [The delete bug, reproduced](test/footgun-dedup-delete.mjs) · [Check every decision](https://spoolhq.xyz/verify) |
| **Ecosystem integration** | TapeRelay for every file, a TapeOut circuit for the upload rule, TapeKit to read the circuit's records, DeWEB for the console itself, USD₮0 on X Layer for payments | [What Spool uses](#what-spool-uses-from-tapeout-and-x-layer) · [the console on DeWEB](https://1421-2-265.tapekit.org/) |
| **Product readiness and UX** | Live at spoolhq.xyz: sign up in a minute with no email (your own keys, public or private buckets, top-ups from your wallet, plain-English [terms](https://spoolhq.xyz/terms) and a report form), one-click test keys, one-command encrypted backups, a console in English and Chinese that works on phones, setup guides for each tool, share links that open in TapeRelay's own player. 20/20 checks with the real AWS SDK, all tests run on every push, and a live stress test (100 MB upload, 200-file sync, rclone, restic) | [Docs](https://spoolhq.xyz/docs) · [Tested](#tested) |

**A question we expect: why is the upload rule enforced by the gateway, not a contract?** Files go to TapeRelay's
servers, not to a contract, so no contract can stop an upload, and a transaction per upload would cost gas on every
file. So the gateway reads the rule from the chain, refuses to start if the chain's answers differ from its own, and
publishes every decision with its inputs. Anyone can replay the full log against circuit #6, so a decision that broke
the rule would be visible to everyone.

## Who's using it

**OpenYouTape** ([YouTape](https://x.com/xiaozhanyangx), the open-source video site on DeWEB and TapeRelay) merged Spool
as an optional upload route on December 7: [xiaozhanyangx/OpenYouTape#1](https://github.com/xiaozhanyangx/OpenYouTape/pull/1),
followed by its own docs for the route. Its builder, after trying Spool:

> "It's a fantastic gateway. [...] your tool solves a number of those issues."
> — [@xiaozhanyangx](https://x.com/xiaozhanyangx), builder of OpenYouTape

The route keeps OpenYouTape's own upload as the default. A YouTape site turns it on with a free hosted account and a
public bucket. With Spool on, videos go up through the S3 API and come back as
the same TapeRelay file reference, so the player is unchanged (tested with a 19 MiB upload read back the player's way).

## Try it in two minutes

1. Open [spoolhq.xyz](https://spoolhq.xyz) and click **Create a free account**. Name a bucket, pick public or private,
   and you get your own S3 keys on X Layer mainnet: 2 GB free with no time limit, no email, no wallet. (Just looking?
   **Get a free test key** gives you 100 MiB for 7 days in one click.)
2. Upload from the console, or from your own tools:

```bash
export AWS_ACCESS_KEY_ID=<access key>  AWS_SECRET_ACCESS_KEY=<secret key>
export AWS_ENDPOINT_URL=https://spoolhq.xyz  AWS_DEFAULT_REGION=us-east-1
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required

aws s3 sync ./photos s3://<your bucket>/photos      # now on TapeRelay
```

3. Click a file in the console to see its copies on each TapeRelay server, or share it as a link that opens in
   TapeRelay's own player.

Settings for rclone, restic, Python, JavaScript, MCP and x402 are on the [docs page](https://spoolhq.xyz/docs).

## Who it's for

TapeRelay launched in November 2026 and lifted TapeOut's file limit from 8.4 MB to about 1 PiB. Using it directly
means learning a new client library, circuits, developer keys, manifests, claims, replicas and pointers. Storj
reached developers through S3 compatibility, and Filebase built a business on exactly that layer, because developers
already have the tools, the SDKs and the habits.

Spool is that front door for TapeRelay, for:

- **Developers with apps that already use S3**, who can move files to X Layer by changing one setting.
- **People backing up**, with one command (`spool backup`, below), or with rclone, restic or the AWS CLI they already know.
- **AI agents**, which get a place to keep files through MCP, and can pay per upload with x402.
- **TapeRelay apps**, which can stop keeping manifest hashes and stop risking the delete bug below.

**How it makes money:** Spool is MIT-licensed and free to run on your own circuit. The hosted gateway at spoolhq.xyz
is the business:

| | Price | |
|---|---|---|
| Self-host | $0 | MIT, your own circuit and keys |
| Hosted, 3 copies | **$0.06 per GB-month** in USDT on X Layer | first 2 GB free, no download fees |
| Hosted, 1 copy | $0.02 per GB-month | for data you also keep elsewhere |
| Agents (x402) | 0.01 USD₮0 per MiB, minimum 0.001 | no account, paid per upload |

Where the price comes from: each TapeRelay server sells 5 GiB for 90 days for 0.005 BEM (its `/v1/info` says so), so
three copies cost 0.001 BEM per GiB-month, about $0.02–0.05 at recent BEM prices. The rest pays for the gateway, the
keeper and support. For comparison, AWS S3 Standard is about $0.023 per GB-month for one region and charges for
downloads. If BEM moves a lot, the price follows, with 30 days' notice. Hosted accounts are open today with 3 copies;
the 1-copy option isn't open yet.

## What Spool handles for you

| TapeRelay behaviour | What a normal app would do | What Spool does |
|---|---|---|
| Public uploads can be read by anyone who has the hash | Assume buckets are private | Private buckets are encrypted (AES-256-GCM) before anything leaves the gateway, in segments that line up with TapeRelay's 1 MiB chunks so byte-range reads stay cheap |
| Identical chunks are stored once per circuit, and `remove()` releases every chunk not listed in `keep` | Delete one file and silently break others that share content | Counts who uses every stored piece and releases a piece only when nothing uses it ([reproduction of the bug](test/footgun-dedup-delete.mjs)) |
| Servers don't copy data to each other; checking and repairing copies is left to the app | Never check | The keeper sweeps every server, re-claims or re-uploads missing pieces, and shows copy health per file |
| The app must remember every manifest hash | Keep a database | The catalog is encrypted, stored on TapeRelay and found through a signed `spool-catalog` pointer on your circuit. `spool restore` rebuilds a gateway from `config.json` alone |
| Files must be at least 1 byte | Upload an empty file and fail | Empty files are kept in the catalog without a TapeRelay file |
| TapeRelay has no testnet | Spend real OKB to try anything | `spool dev` runs local TapeRelay-compatible servers, so the official client libraries work end to end for free |
| TapeRelay's player needs its own encrypted-file format | Send a raw download link | One click stores a copy in that format and gives a link that opens in TapeRelay's player (`www.taperelay.com/f/…`). The file key sits after the `#`, so no server sees it ([round-trip test](test/share-roundtrip.mjs)) |

![A Spool share link opened in TapeRelay's own player](docs/img/taperelay-player.png)

## Proof on X Layer

Everything Spool claims about X Layer is checked live on [spoolhq.xyz/verify](https://spoolhq.xyz/verify), with every
address linked to OKLink (JSON for scripts: [/_spool/verify](https://spoolhq.xyz/_spool/verify)).

![The Verify page: seven live checks against X Layer](docs/img/verify.png)

**Servers.** Spool reads circuit 1421.2.265's records from X Layer with TapeKit: who holds it, its container, and the
server list the holder registered on chain (TapeRelay's discovery file, SHA-256 checked). Every server the gateway
stores on must be in that list.

**The upload rule is a TapeOut circuit.** Every upload is decided by one rule over 8 yes/no facts: owner key, test
key, paid agent, key not expired, fits the quota, right size, own bucket, uploads paused. The rule is a 19-gate NAND
circuit ([src/policy.js](src/policy.js)), taped out on X Layer as circuit #6 on processor
`0xda659f36172e644424d4c009bdcec23818f0a2f9`, so anyone can read it and nobody can quietly change who may write or
how much. The gateway reads all 256 answers from the chain at startup and allows an upload only when the circuit and
the same rule in plain code agree; a circuit that answers differently is refused ([checks](test/policy.mjs)). The rule
is enforced by the gateway, which reads it from the chain, not by a contract: uploads go to TapeRelay's servers, so no
contract can stop one. Instead, every decision is checkable: the gateway writes down the 8 facts behind each decision,
chained by SHA-256 and copied to TapeRelay behind the signed `spool-decisions` pointer, and each upload gets its entry
back as a receipt (`x-spool-decision`, `x-spool-receipt`). **Check every decision** on the Verify page replays the log
in your browser against circuit #6 on X Layer, without going through Spool. Making a new TapeOut processor costs
0.1 BEM, so the rule sits on an existing public processor that sells NAND gates for OKB (about 0.002 OKB in total).

**The console runs on DeWEB.** **Publish to DeWEB** in the console turns a bucket (or the console itself) into a
website at your circuit, e.g. [1421-2-265.tapekit.org](https://1421-2-265.tapekit.org/). Spool works out which files
are new or changed with TapeKit, your wallet signs every transaction (Spool never holds a private key), it resumes
where it stopped, never touches TapeRelay's `.well-known/` discovery file, and re-reads the chain afterwards to confirm
every byte. Gas only: publishing the console costs well under 0.001 OKB.

### What Spool uses from TapeOut and X Layer

| | Used? | What for |
|---|---|---|
| TapeRelay | Yes | Every file lives on TapeRelay servers, claimed by circuit 1421.2.265 on X Layer |
| TapeOut circuits | Yes | The upload rule, circuit #6 on processor `0xda659f36172e644424d4c009bdcec23818f0a2f9` |
| TapeKit | Yes | Reads the circuit's records and server list for the Verify page, and plans DeWEB publishing |
| DeWEB | Yes | The console is published on DeWEB, and any bucket can be published as a website |
| TapeSend | No | Spool sends no messages. Share links open in TapeRelay's own player instead |
| TapeCode | No | The upload rule is taped out from Spool's console with the circuit holder's wallet |
| FabX | No | Spool doesn't take part in circuit design challenges or mining |

## Back up a computer

```bash
npx -y github:miracle352/spool backup ~/Documents      # asks for a password, gets a free test key if you have none
npx -y github:miracle352/spool backup restore ./restored
npx -y github:miracle352/spool backup schedule ~/Documents
```

`spool backup` needs nothing but Node.js 22. It cuts files into 8 MiB pieces and encrypts each one on your computer
(AES-256-GCM, key from your password with scrypt) before sending it, so the gateway and TapeRelay only hold
ciphertext, even on a hosted gateway. Pieces are named by a keyed hash, so unchanged pieces are never sent twice and
the names reveal nothing. Each run is a snapshot you can restore whole or in part, and every piece is checked against
its name on the way back. `schedule` prints the cron or Task Scheduler line to run it nightly.
Test: [test/backup.mjs](test/backup.mjs).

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

**x402.** Agents with no keys can upload into the `agents` bucket by paying in USD₮0 on X Layer. An unpaid `PUT` gets
`402 Payment Required` with a price (default 0.01 USD₮0 per MiB, minimum 0.001). The agent signs an EIP-3009
`transferWithAuthorization` and retries with `X-PAYMENT`. Spool checks the signature against USD₮0's on-chain domain,
the amount, payee, time window, that the nonce is unused and that the payer holds the funds. Then it **collects the
payment on X Layer before storing the file**: it submits the signed transfer to USD₮0 from a settler wallet that only
pays gas (about 0.000002 OKB per payment), and the response's `X-PAYMENT-RESPONSE` carries the transaction hash. The
first real one: 0.001 USD₮0 from an agent wallet to the circuit holder,
[`0x1f836196…`](https://www.oklink.com/xlayer/tx/0x1f836196e539d9ace74cffc91021747a873d2af75aeab4d54b76273a43135c60).

Try it in the browser: **Pay for one upload with your wallet** on [spoolhq.xyz/console](https://spoolhq.xyz/console)
signs the payment in OKX Wallet. From code:
`AGENT_PRIVATE_KEY=0x… node examples/x402-agent.mjs https://spoolhq.xyz ./file.png`. To collect on your own gateway, run `spool settler-key`, set `SPOOL_SETTLER_KEY`, and send that wallet a
little OKB; without it, payments are checked and kept as receipts, or settled through OKX's facilitator with
`OKX_API_KEY`/`OKX_API_SECRET`/`OKX_API_PASSPHRASE`.

## Run it yourself

Requires Node.js 22 or newer.

**Locally, no tokens needed:**

```bash
git clone https://github.com/miracle352/spool && cd spool && npm install
node src/cli.js dev            # Spool + 3 local TapeRelay-compatible servers
```

It prints an endpoint and keys. Open `http://localhost:9000/console`, or use any S3 tool with the printed `AWS_*`
variables.

**On X Layer mainnet:**

1. In the [TapeRelay console](https://www.taperelay.com/console/), open a circuit on X Layer (one-click setup,
   0.08 OKB plus a fraction of a cent of gas).
2. Create a developer key with the **objects**, **release** and **pointers** scopes.
3. Run Spool with it:

```bash
TAPERELAY_KEY=trk1_... node src/cli.js serve --backend taperelay
```

Keep `.spool/config.json` safe: it holds your S3 keys and the master key that encrypts private buckets. With it and
your developer key, `node src/cli.js restore --backend taperelay` brings everything back on a new machine. Settings:
`SPOOL_X402_PAYTO=0x…` turns on x402 uploads (and, with `SPOOL_SETTLER_KEY`, account top-ups), `SPOOL_TRIALS=off`
turns off test keys, `SPOOL_HOSTED=off` turns off sign-ups (`SPOOL_HOSTED_FREE_GB`, `SPOOL_HOSTED_USDT_PER_GB_MONTH`
and `SPOOL_HOSTED_FREE_TOTAL_GB` set the free allowance, the price and a cap on free storage overall),
`SPOOL_PAUSE_UPLOADS=1` pauses uploads.

## Tested

- **S3 compatibility:** 20/20 checks with the real AWS SDK for Python ([test/compat_boto3.py](test/compat_boto3.py)),
  against the local store, one and three TapeRelay-compatible servers. The AWS CLI's `mb`, `sync` both ways (re-sync
  uploads nothing), multipart `cp`, `mv`, `rm --recursive` and `rb` work too.
- **Every push:** `npm test` runs all suites against a fresh local gateway on GitHub (badge at the top): S3
  compatibility, test-key limits and privacy, hosted accounts (own buckets only, limits, keys, privacy from the
  demo key, reports and takedowns), hourly billing and USD₮0 top-ups, share links opened with the official TapeRelay
  client, the delete bug, and the upload rule's 256 answers.
- **From your own computer:** `node scripts/stress.mjs` runs a 100 MB upload checked byte for byte, a 200-file
  folder sync with changes and `--delete`, a presigned link, and rclone and restic if installed, against the live
  gateway. Works on Windows, macOS and Linux.

<details>
<summary>How it works inside</summary>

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
  server-side copy (no re-upload within the same encryption mode), ListObjects v1/v2, batch delete.
- **TapeRelay**: uses `@taperelay/client` and `@tapestore/client` (pinned to `0.1.0-test.132`). Every object is a
  TapeRelay public file (of ciphertext, for private buckets) stored on all servers in your developer key.
- **Console**: one page served by the gateway at `/console`. It signs its own S3 requests in the browser with your
  keys, so it uses exactly the API your tools use. English and Chinese.
- **Uploading from cloud servers to spoolhq.xyz**: the hosted gateway sits behind Cloudflare, which refuses one upload
  style from datacenter IPs (`STREAMING-UNSIGNED-PAYLOAD-TRAILER`, the default in AWS SDKs since 2025). Set
  `AWS_REQUEST_CHECKSUM_CALCULATION=when_required`, or `request_checksum_calculation="when_required"` in boto3 and
  `requestChecksumCalculation: "WHEN_REQUIRED"` in the JavaScript SDK. Spool itself accepts both.

</details>

## Available today, and what's next

**Today:**
- Self-hosting, free and open source: `spool serve` on your own circuit, with your own keys.
- The hosted gateway at spoolhq.xyz on circuit 1421.2.265, X Layer mainnet: the console (also on DeWEB), a read-only
  demo and one-click test keys.
- Hosted accounts anyone can open in a minute: your own keys and buckets (public or private), 2 GB free, then $0.06
  per GB a month charged hourly from a balance you top up with your wallet in USD₮0, collected on X Layer before it's
  credited. Over the limit, uploads stop and nothing is deleted. [Terms](https://spoolhq.xyz/terms), with a form to
  report a file.
- MCP for agents, and x402 uploads paid in USD₮0, collected on X Layer before the file is stored.
- A public, checkable log of every upload decision, with a receipt for each upload.
- `spool backup`: encrypted, incremental backups of any folder in one command.

**Next, after the hackathon.** Prize money is released against milestones, so these are the milestones we'd sign up to:

| By | Milestone | Measured by |
|---|---|---|
| Jan 2027 | 20 paying hosted accounts (sign-up and USDT top-ups are live since Dec 7) | accounts with a balance, USDT received on chain |
| Feb 2027 | Hosted storage spread across more circuits, so it grows past TapeRelay's 10 GB per circuit and the free tier goes back up | room left on the gateway, free allowance raised for every account |
| Feb 2027 | 3 TapeRelay apps storing through Spool (video sites, agents, release pages) | their buckets and traffic on the public decision log |
| Mar 2027 | `spool backup` as a desktop app for Windows and macOS, nightly by default | weekly active backups |
| Q2 2027 | Gateways run by other operators on their own circuits, listed and checked on X Layer | independent gateways live |
| Q2 2027 | End-to-end encrypted buckets for every S3 tool, not only `spool backup` | gateway holds no keys for those buckets |

## Limits

- On a hosted gateway, the operator holds your developer key and the master key, so it can read private buckets. Run
  Spool yourself, or encrypt before upload (`spool backup` and restic do), to keep them private from us. Details:
  [SECURITY.md](SECURITY.md).
- Hosted storage is limited by the TapeRelay space bought for the gateway's circuit. Spool reads each server's quota
  every two minutes and pauses new uploads and sign-ups before any server is full, with a clear message; stored files
  stay readable.
- TapeRelay is in its test period (client 0.x). Spool pins the client version and keeps all TapeRelay calls in one
  backend file.
- TapeRelay's servers are run by the TapeOut team today; third-party operators aren't open yet.
- Deleted files can stay on TapeRelay servers until their retention ends (at least 30 days), and paid storage packages
  have fixed terms: a lapsed package needs renewing in the TapeRelay console.
- Not supported yet: versioning, object lock, ACLs beyond private/public, lifecycle rules, S3's own static-website
  feature (use Publish to DeWEB instead).

## License

MIT
