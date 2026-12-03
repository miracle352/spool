#!/usr/bin/env node
// Real-world stress test for a Spool gateway, run from your own computer with the tools people actually use.
// Works on Windows (PowerShell), macOS and Linux. Needs Node 18+ and the AWS CLI; uses rclone and restic too if
// they are installed. Nothing here needs a wallet or tokens.
//
// PowerShell:
//   $env:AWS_ACCESS_KEY_ID="<your Spool access key>"; $env:AWS_SECRET_ACCESS_KEY="<your Spool secret key>"
//   node scripts/stress.mjs
// macOS / Linux:
//   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... node scripts/stress.mjs
//
// Options: --endpoint https://spoolhq.xyz   --big 100 (MB)   --files 200   --keep (leave the test bucket in place)
//          --bucket <name> (use a bucket you already have, such as a free test key's; only this test's files are deleted)
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, createReadStream, openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    endpoint: { type: 'string', default: process.env.SPOOL_ENDPOINT || 'https://spoolhq.xyz' },
    big: { type: 'string', default: '100' },
    files: { type: 'string', default: '200' },
    keep: { type: 'boolean', default: false },
    bucket: { type: 'string' }, // use an existing bucket, e.g. a test key's own bucket (it is emptied, not removed)
  },
});
const ENDPOINT = opt.endpoint.replace(/\/$/, '');
const BIG_MB = Number(opt.big), N_FILES = Number(opt.files);
if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
  console.error('Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to your Spool keys first (see the top of this file).');
  process.exit(2);
}
const env = {
  ...process.env,
  AWS_DEFAULT_REGION: 'us-east-1',
  AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
  AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required',
  AWS_PAGER: '',
};
const WIN = process.platform === 'win32';
// Find the real program path, so paths with spaces work and no shell is involved.
const which = (bin) => {
  const r = spawnSync(WIN ? 'where' : 'which', [bin], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : '';
};
const has = (bin) => !!which(bin);
const run = (bin, args, extraEnv = {}) => {
  let file = which(bin) || bin, argv = args;
  if (WIN && /\.(cmd|bat)$/i.test(file)) { argv = ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a}"`).join(' ')}"`]; file = 'cmd.exe'; }
  const r = spawnSync(file, argv, { env: { ...env, ...extraEnv }, encoding: 'utf8', maxBuffer: 64 << 20, windowsVerbatimArguments: file === 'cmd.exe' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${bin} ${args.slice(0, 3).join(' ')} failed:\n${(r.stderr || r.stdout).trim().slice(-800)}`);
  return r.stdout;
};
const aws = (...args) => run('aws', ['--endpoint-url', ENDPOINT, ...args]);

const sha = (path) => new Promise((ok, bad) => {
  const h = createHash('sha256');
  createReadStream(path).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', bad);
});
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
async function hashTree(dir) {
  const out = {};
  for (const f of walk(dir)) out[relative(dir, f).split(sep).join('/')] = await sha(f);
  return out;
}
function sameTree(a, b) {
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return `${ka.length} files vs ${kb.length}`;
  for (const k of ka) if (a[k] !== b[k]) return `${k} differs`;
  return '';
}

const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  process.stdout.write(`  ${name} ... `);
  try {
    const note = (await fn()) || '';
    const s = (Date.now() - t0) / 1000;
    results.push({ name, ok: true, s, note });
    console.log(`ok (${s.toFixed(1)} s)${note ? '  ' + note : ''}`);
  } catch (e) {
    const s = (Date.now() - t0) / 1000;
    results.push({ name, ok: false, s, note: e.message.split('\n')[0] });
    console.log(`FAILED (${s.toFixed(1)} s)\n${e.message.replace(/^/gm, '      ')}`);
  }
}
const skip = (name, why) => { results.push({ name, ok: null, s: 0, note: why }); console.log(`  ${name} ... skipped (${why})`); };

if (!has('aws')) { console.error('The AWS CLI is not installed. Get it from https://aws.amazon.com/cli/ and run this again.'); process.exit(2); }
const work = mkdtempSync(join(tmpdir(), 'spool-stress-'));
const OWN = !!opt.bucket;
const BUCKET = opt.bucket || `stress-${Date.now().toString(36)}`;
const RUN = OWN ? `stress-${Date.now().toString(36)}/` : '';
const S3 = `s3://${BUCKET}${RUN ? '/' + RUN.slice(0, -1) : ''}`;
console.log(`Spool stress test against ${ENDPOINT}, bucket ${BUCKET}`);
console.log(`Working folder: ${work}\n`);

// Test data: one big random file and a folder tree of small files of mixed sizes, some identical.
const big = join(work, 'big.bin');
{
  const fd = openSync(big, 'w');
  for (let i = 0; i < BIG_MB; i++) writeSync(fd, randomBytes(1 << 20));
  closeSync(fd);
}
const tree = join(work, 'tree');
const shared = randomBytes(40_000);
for (let i = 0; i < N_FILES; i++) {
  const d = join(tree, `dir${i % 7}`, i % 3 ? `sub${i % 4}` : '');
  mkdirSync(d, { recursive: true });
  const body = i % 25 === 0 ? shared : randomBytes(500 + Math.floor(Math.random() * 120_000));
  writeFileSync(join(d, `file-${i}${i % 5 ? '.txt' : ' with space.json'}`), body);
}
const treeBytes = walk(tree).reduce((a, f) => a + statSync(f).size, 0);
const mbps = (bytes, s) => `${(bytes / (1 << 20) / s).toFixed(1)} MB/s`;

await step('reach the gateway', async () => {
  const r = await fetch(`${ENDPOINT}/_spool/health`);
  if (!r.ok) throw new Error(`health check returned ${r.status}`);
});
if (!OWN) await step('create a bucket', () => { aws('s3', 'mb', S3); });
await step(`upload a ${BIG_MB} MB file (multipart)`, () => {
  const t = Date.now(); aws('s3', 'cp', big, `${S3}/big.bin`, '--only-show-errors');
  return mbps(BIG_MB << 20, (Date.now() - t) / 1000);
});
await step(`download it and compare every byte`, async () => {
  const back = join(work, 'big.back');
  const t = Date.now(); aws('s3', 'cp', `${S3}/big.bin`, back, '--only-show-errors');
  const speed = mbps(BIG_MB << 20, (Date.now() - t) / 1000);
  if ((await sha(big)) !== (await sha(back))) throw new Error('downloaded file differs from the original');
  rmSync(back);
  return speed;
});
await step(`sync a folder of ${N_FILES} files (${(treeBytes / (1 << 20)).toFixed(1)} MB)`, () => {
  const t = Date.now(); aws('s3', 'sync', tree, `${S3}/tree`, '--only-show-errors');
  return `${(N_FILES / ((Date.now() - t) / 1000)).toFixed(1)} files/s`;
});
await step('sync again uploads nothing', () => {
  const out = aws('s3', 'sync', tree, `${S3}/tree`, '--dryrun');
  const n = out.split('\n').filter((l) => l.includes('upload')).length;
  if (n) throw new Error(`${n} files would be uploaded again`);
});
await step('list every file', () => {
  const n = aws('s3', 'ls', `${S3}/tree/`, '--recursive').trim().split('\n').filter(Boolean).length;
  if (n !== N_FILES) throw new Error(`listed ${n}, expected ${N_FILES}`);
  return `${n} files`;
});
await step('change 5 files, delete 3, sync with --delete', () => {
  const files = walk(tree);
  for (const f of files.slice(0, 5)) writeFileSync(f, randomBytes(3000));
  for (const f of files.slice(-3)) rmSync(f);
  aws('s3', 'sync', tree, `${S3}/tree`, '--delete', '--only-show-errors');
  const n = aws('s3', 'ls', `${S3}/tree/`, '--recursive').trim().split('\n').filter(Boolean).length;
  if (n !== N_FILES - 3) throw new Error(`listed ${n}, expected ${N_FILES - 3}`);
});
await step('download the folder and compare every file', async () => {
  const down = join(work, 'down');
  aws('s3', 'sync', `${S3}/tree`, down, '--only-show-errors');
  const diff = sameTree(await hashTree(tree), await hashTree(down));
  if (diff) throw new Error(diff);
});
await step('presigned link opens without keys', async () => {
  const url = aws('s3', 'presign', `${S3}/big.bin`, '--expires-in', '600').trim();
  const r = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
  if (r.status !== 206 && r.status !== 200) throw new Error(`link returned ${r.status}`);
  const first = Buffer.from(await r.arrayBuffer()).subarray(0, 1024);
  if (!first.equals(readFileSync(big).subarray(0, 1024))) throw new Error('link returned the wrong bytes');
});

// rclone and restic read their settings from the environment, so nothing is written to your config files.
const rcloneEnv = {
  RCLONE_CONFIG_SPOOL_TYPE: 's3', RCLONE_CONFIG_SPOOL_PROVIDER: 'Other', RCLONE_CONFIG_SPOOL_ENDPOINT: ENDPOINT,
  RCLONE_CONFIG_SPOOL_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, RCLONE_CONFIG_SPOOL_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
  RCLONE_CONFIG_SPOOL_FORCE_PATH_STYLE: 'true', RCLONE_CONFIG_SPOOL_REGION: 'us-east-1',
};
if (has('rclone')) {
  await step('rclone: copy the folder and check it', () => {
    run('rclone', ['copy', tree, `spool:${BUCKET}/${RUN}rclone`], rcloneEnv);
    run('rclone', ['check', tree, `spool:${BUCKET}/${RUN}rclone`, '--one-way'], rcloneEnv);
  });
} else skip('rclone', 'not installed');

if (has('restic')) {
  const resticEnv = {
    RESTIC_REPOSITORY: `s3:${ENDPOINT}/${BUCKET}/${RUN}restic`,
    RESTIC_PASSWORD: randomBytes(12).toString('hex'),
  };
  await step('restic: back up, verify and restore', async () => {
    run('restic', ['init'], resticEnv);
    run('restic', ['backup', tree, '--quiet'], resticEnv);
    run('restic', ['check', '--read-data'], resticEnv);
    const to = join(work, 'restored');
    run('restic', ['restore', 'latest', '--target', to], resticEnv);
    const restoredRoot = walk(to).find((f) => f.endsWith(`file-1.txt`));
    if (!restoredRoot) throw new Error('restore produced no files');
  });
} else skip('restic', 'not installed');

if (!opt.keep) {
  await step(OWN ? 'delete everything this test stored' : 'delete everything and remove the bucket', () => {
    aws('s3', 'rm', S3, '--recursive', '--only-show-errors');
    if (!OWN) aws('s3', 'rb', S3);
  });
}
rmSync(work, { recursive: true, force: true });

const passed = results.filter((r) => r.ok === true).length, failed = results.filter((r) => r.ok === false).length;
console.log(`\n${passed} passed, ${failed} failed, ${results.filter((r) => r.ok === null).length} skipped`);
console.log(`${process.platform}, node ${process.version}, ${run('aws', ['--version']).trim() || 'aws cli'}`);
process.exit(failed ? 1 : 0);
