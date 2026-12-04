# Use TapeRelay from the tools you already have

[English](#english) · [简体中文](#简体中文)

## English

A working, copy-paste example: store files on TapeRelay (X Layer) with the AWS CLI, rclone, restic, Python (boto3) and
JavaScript (AWS SDK v3), through a [Spool](https://github.com/miracle352/spool) gateway. Plus one TapeRelay pitfall
that loses data, and how to avoid it with the official client.

Every script checks its own result (byte-for-byte compares, `rclone check`, a restic restore), so a green `ok` means
the file really went through TapeRelay and came back.

### 1. Pick an endpoint (no tokens needed for a or b)

**a. Local, free, offline.** Spool with three local TapeRelay-compatible nodes:

```bash
git clone https://github.com/miracle352/spool && cd spool && npm install
node src/cli.js dev --port 9000          # prints SPOOL keys
aws --endpoint-url http://localhost:9000 s3 mb s3://quickstart   # with those keys in AWS_* variables
```

**b. X Layer mainnet, free test key.** Click **Get a free test key** on [spoolhq.xyz](https://spoolhq.xyz). You get keys
and a private, encrypted bucket (100 MiB, 7 days) on circuit 1421.2.265.

**c. Your own circuit.** Open a circuit in the [TapeRelay console](https://www.taperelay.com/console/) (0.0813 OKB once),
make a developer key with `objects`, `release` and `pointers`, then `TAPERELAY_KEY=trk1_… node src/cli.js serve --backend taperelay`.

### 2. Run it

```bash
cd examples/taperelay-quickstart && npm install
export SPOOL_ENDPOINT=https://spoolhq.xyz      # or http://localhost:9000
export SPOOL_ACCESS_KEY=… SPOOL_SECRET_KEY=… SPOOL_BUCKET=…
./quickstart.sh          # AWS CLI, rclone and restic (each skipped if not installed)
python3 upload.py        # boto3: put, get, a range read
node upload.mjs          # AWS SDK for JavaScript
node safe-delete.mjs     # the pitfall below, against a local node
```

Output on mainnet:

```
AWS CLI
  ok  5 MB file up and back, byte for byte
  ok  folder synced (3 files)
  ok  second sync uploads nothing
  ok  presigned link works without keys
rclone
  ok  rclone copy + check: every file matches
restic
  ok  restic backup and restore match
ok  boto3: 2.5 MB put, get and a range read match
ok  AWS SDK for JavaScript: 1.5 MB put and get match
```

### 3. Pitfalls worth knowing

**Deleting one file can release chunks another file still uses.** TapeRelay stores identical 1 MiB chunks once per
container. `store.remove(manifest, { keep })` releases every chunk of that file except those used by the files in
`keep`. Pass `keep: []` and every file sharing a chunk stops being counted as stored, then disappears when retention
ends. `safe-delete.mjs` shows both, with `@tapestore/client` only:

```
wrong  remove(v1, { keep: [] })        released 6, kept 0; final.tif now missing 3 pieces
right  remove(v1, { keep: [final] })   released 3, kept 3; final.tif missing 0 pieces
```

Keep a list of every manifest your app still uses and pass it on each delete, or use a gateway that counts chunk
references (Spool does).

**Uploads are public by default.** Anyone with a public file's hash can read it. Encrypt first (Spool's private buckets
do; restic always does), or use TapeRelay's encrypted files.

**Newer AWS SDKs add a checksum trailer.** Some proxies refuse that upload style. Set
`AWS_REQUEST_CHECKSUM_CALCULATION=when_required` (boto3: `request_checksum_calculation="when_required"`, JS:
`requestChecksumCalculation: 'WHEN_REQUIRED'`).

**Empty files can't be TapeRelay files** (1 byte minimum). Spool keeps them in its catalog instead.

**Released chunks linger.** Unreferenced objects stay on nodes for about 30 days, and paid packages have fixed terms:
renew them in the TapeRelay console.

MIT licensed, like the rest of Spool.

## 简体中文

一个能直接运行的示例：通过 [Spool](https://github.com/miracle352/spool) 网关，用 AWS CLI、rclone、restic、Python（boto3）和
JavaScript（AWS SDK v3）把文件存进 X Layer 上的 TapeRelay。另外附一个会导致数据丢失的 TapeRelay 坑，以及用官方客户端怎么避开。

每个脚本都会自己核对结果（逐字节比较、`rclone check`、restic 恢复），看到绿色的 `ok`，就说明文件真的经过 TapeRelay 存进去又取回来了。

**选一个网关（a、b 都不需要代币）**

- **a. 本地、免费、离线**：`node src/cli.js dev --port 9000` 启动 Spool 和三个本地 TapeRelay 兼容节点。
- **b. X Layer 主网免费测试密钥**：在 [spoolhq.xyz](https://spoolhq.xyz) 点 **Get a free test key**，得到密钥和一个私有加密桶（100 MiB，7 天）。
- **c. 你自己的电路**：在 [TapeRelay 控制台](https://www.taperelay.com/console/) 开通电路（一次 0.0813 OKB），生成带 `objects`、`release`、`pointers` 权限的开发者密钥，然后运行 `serve --backend taperelay`。

**运行**：设置 `SPOOL_ENDPOINT`、`SPOOL_ACCESS_KEY`、`SPOOL_SECRET_KEY`、`SPOOL_BUCKET`，然后运行 `./quickstart.sh`、`python3 upload.py`、`node upload.mjs`、`node safe-delete.mjs`。

**值得知道的坑**

- **删除一个文件可能释放另一个文件还在用的分片。** TapeRelay 在同一个容器里相同的 1 MiB 分片只存一份。`store.remove(manifest, { keep })` 会释放这个文件的所有分片，`keep` 里列出的文件用到的除外。传 `keep: []`，所有共享分片的文件都不再被记为已存储，保留期一过就没了。`safe-delete.mjs` 用 `@tapestore/client` 演示了错误和正确两种写法。记下应用里还在用的每个清单，每次删除都传进去，或者用会统计分片引用的网关（Spool 就是）。
- **默认上传是公开的。** 拿到公开文件哈希的人都能读取。先加密（Spool 私有桶会加密，restic 一直加密），或使用 TapeRelay 的加密文件。
- **新版 AWS SDK 会加校验尾部。** 有些代理不接受这种上传方式。设置 `AWS_REQUEST_CHECKSUM_CALCULATION=when_required`。
- **空文件不能作为 TapeRelay 文件**（至少 1 字节），Spool 把它们记在自己的目录里。
- **释放的分片还会留一段时间。** 不再被引用的对象大约保留 30 天；付费套餐有固定期限，到期请在 TapeRelay 控制台续费。

MIT 许可。
