// spool backup: encrypted, incremental backups of a folder to any Spool gateway, with nothing else to install.
//
//   spool backup ~/Documents           back up (asks for a password the first time)
//   spool backup list                  list snapshots
//   spool backup restore ./restored    restore the latest snapshot (--snapshot <id> for another)
//   spool backup schedule ~/Documents  print the line that runs it every day (cron or Windows Task Scheduler)
//
// Files are cut into 8 MiB pieces and each piece is encrypted on this computer (AES-256-GCM, key from your password
// with scrypt) before it is sent. The gateway, and TapeRelay behind it, only ever see ciphertext. A piece is named by
// a keyed hash of its contents, so unchanged pieces are never sent twice, and the name says nothing about the data.
// Every snapshot is a list of files and the pieces they are made of, encrypted the same way.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readFile, writeFile, mkdir, stat, readdir, lstat, open, utimes, chmod } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join, resolve, relative, basename, dirname, sep } from 'node:path';
import { S3Client } from './s3client.js';

const PIECE = 8 * 1024 * 1024;
const MiB = 1024 * 1024;
const DEFAULT_EXCLUDE = ['.DS_Store', 'Thumbs.db', 'desktop.ini', 'node_modules', '.cache', '$RECYCLE.BIN', '.Trash'];
const HOME = join(homedir(), '.spool-backup');
const scrypt = (pw, salt, n) => new Promise((ok, no) => scryptCb(pw, salt, 64, { N: n, r: 8, p: 1, maxmem: 256 * MiB }, (e, k) => (e ? no(e) : ok(k))));

const fmt = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= MiB ? `${(n / MiB).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`);
const say = (s) => process.stderr.write(s + '\n');
const n = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// ---------- settings: endpoint, keys, bucket, kept in ~/.spool-backup/config.json ----------

async function loadSettings(opts) {
  await mkdir(HOME, { recursive: true });
  const file = join(HOME, 'config.json');
  let s = {};
  try { s = JSON.parse(await readFile(file, 'utf8')); } catch { /* first run */ }
  const env = process.env;
  s.endpoint = opts.endpoint || env.SPOOL_ENDPOINT || s.endpoint || 'https://spoolhq.xyz';
  // Only SPOOL_* variables: AWS_* ones usually point at real AWS and would override the saved Spool keys.
  s.accessKey = env.SPOOL_ACCESS_KEY || s.accessKey;
  s.secretKey = env.SPOOL_SECRET_KEY || s.secretKey;
  s.bucket = opts.bucket || env.SPOOL_BACKUP_BUCKET || s.bucket;
  s.prefix = (opts.prefix ?? s.prefix ?? `backups/${hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'computer'}`).replace(/^\/+|\/+$/g, '');
  if (!s.accessKey || !s.secretKey || !s.bucket) {
    say(`No Spool keys yet. Getting a free test key from ${s.endpoint} ...`);
    const res = await fetch(`${s.endpoint.replace(/\/+$/, '')}/_spool/trial`, { method: 'POST' });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `could not get a test key (${res.status}). Set SPOOL_ACCESS_KEY, SPOOL_SECRET_KEY and SPOOL_BACKUP_BUCKET instead.`);
    Object.assign(s, { accessKey: j.accessKey, secretKey: j.secretKey, bucket: j.bucket, trialExpires: j.expires, trialQuota: j.quota });
    say(`Test key ${j.accessKey}: bucket ${j.bucket}, ${fmt(j.quota)}, until ${new Date(j.expires).toDateString()}.`);
  }
  await writeFile(file, JSON.stringify(s, null, 2), { mode: 0o600 });
  return s;
}

// ---------- password and keys ----------

function askHidden(prompt) {
  return new Promise((ok, no) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return no(new Error('Set SPOOL_BACKUP_PASSWORD when running without a terminal.'));
    process.stderr.write(prompt);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let pw = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stderr.write('\n'); return ok(pw); }
        if (c === '\u0003') { process.stderr.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') pw = pw.slice(0, -1); else pw += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function password(confirm) {
  if (process.env.SPOOL_BACKUP_PASSWORD) return process.env.SPOOL_BACKUP_PASSWORD;
  const a = await askHidden('Backup password: ');
  if (confirm) {
    if (a.length < 8) throw new Error('Use at least 8 characters.');
    const b = await askHidden('Again, to be sure: ');
    if (a !== b) throw new Error('The two passwords are different.');
    say('Keep this password safe. Without it nobody, including us, can read the backup.');
  }
  return a;
}

/** The repository file (<prefix>/spool-backup.json): salt and a check value, nothing secret. */
async function openRepo(c, s, { create }) {
  const key = `${s.prefix}/spool-backup.json`;
  let repo = null;
  try { repo = JSON.parse(await (await c.request('GET', s.bucket, key)).text()); } catch (e) { if (e.status !== 404) throw e; }
  if (!repo) {
    if (!create) throw new Error(`No backup found at ${s.bucket}/${s.prefix}.`);
    const pw = await password(true);
    const salt = randomBytes(16), n = 1 << 15;
    const keys = split(await scrypt(pw, salt, n));
    repo = { v: 1, kdf: { name: 'scrypt', n, r: 8, p: 1, salt: salt.toString('base64') }, check: mac(keys.mac, 'spool-backup').toString('hex'), created: new Date().toISOString() };
    await c.request('PUT', s.bucket, key, { body: Buffer.from(JSON.stringify(repo)), headers: { 'content-type': 'application/json' } });
    return keys;
  }
  const keys = split(await scrypt(await password(false), Buffer.from(repo.kdf.salt, 'base64'), repo.kdf.n));
  const want = Buffer.from(repo.check, 'hex');
  if (!timingSafeEqual(want, mac(keys.mac, 'spool-backup'))) throw new Error('Wrong password for this backup.');
  return keys;
}

const split = (k) => ({ enc: k.subarray(0, 32), mac: k.subarray(32) });
const mac = (k, data) => createHmac('sha256', k).update(data).digest();

function seal(key, plain) {
  const z = deflateRawSync(plain, { level: 6 });
  const packed = z.length < plain.length * 0.95 ? Buffer.concat([Buffer.from([1]), z]) : Buffer.concat([Buffer.from([0]), plain]);
  const iv = randomBytes(12);
  const ci = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([ci.update(packed), ci.final()]);
  return Buffer.concat([Buffer.from('SPB1'), iv, body, ci.getAuthTag()]);
}

function open_(key, blob) {
  if (blob.subarray(0, 4).toString() !== 'SPB1') throw new Error('not a Spool backup piece');
  const iv = blob.subarray(4, 16), tag = blob.subarray(blob.length - 16), body = blob.subarray(16, blob.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
  const packed = Buffer.concat([d.update(body), d.final()]);
  return packed[0] === 1 ? inflateRawSync(packed.subarray(1)) : packed.subarray(1);
}

// ---------- listing ----------

async function listAll(c, bucket, prefix) {
  const out = [];
  let token;
  do {
    const q = { 'list-type': '2', prefix, 'max-keys': '1000', ...(token ? { 'continuation-token': token } : {}) };
    const xml = await (await c.request('GET', bucket, '', { query: q })).text();
    for (const m of xml.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g)) out.push({ key: m[1].replace(/&amp;/g, '&'), size: Number(m[2]) });
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] : null;
  } while (token);
  return out;
}

async function walk(root, exclude) {
  const files = [];
  async function go(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) { say(`  skipped ${dir}: ${e.code || e.message}`); return; }
    for (const d of entries) {
      if (exclude.includes(d.name)) continue;
      const p = join(dir, d.name);
      if (d.isDirectory()) await go(p);
      else if (d.isFile()) files.push(p);
    }
  }
  await go(root);
  return files;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------- commands ----------

export async function backup(folder, opts = {}) {
  const root = resolve(folder);
  if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`${root} is not a folder.`);
  const s = await loadSettings(opts);
  const c = new S3Client({ endpoint: s.endpoint, accessKey: s.accessKey, secretKey: s.secretKey });
  const keys = await openRepo(c, s, { create: true });
  const started = Date.now();

  const have = new Set((await listAll(c, s.bucket, `${s.prefix}/data/`)).map((o) => o.key.split('/').pop()));
  const cacheFile = join(HOME, `cache-${createHash('sha256').update(`${s.endpoint}|${s.bucket}|${s.prefix}|${root}`).digest('hex').slice(0, 16)}.json`);
  let cache = {};
  try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { /* first backup */ }

  const exclude = [...DEFAULT_EXCLUDE, ...(opts.exclude || [])];
  const paths = await walk(root, exclude);
  say(`Backing up ${n(paths.length, 'file')} from ${root} to ${s.bucket}/${s.prefix} on ${s.endpoint}`);

  const entries = [];
  const stats = { files: 0, bytes: 0, newPieces: 0, sentBytes: 0, reused: 0, changed: 0 };
  const nextCache = {};
  let last = 0;
  const progress = (force) => {
    if (!process.stderr.isTTY && !force) return;
    const now = Date.now();
    if (!force && now - last < 500) return;
    last = now;
    process.stderr.write(`\r  ${stats.files}/${paths.length} files, ${fmt(stats.bytes)} read, ${n(stats.newPieces, 'new piece')} sent (${fmt(stats.sentBytes)})   `);
  };

  await pool(paths, 4, async (p) => {
    const rel = relative(root, p).split(sep).join('/');
    let st;
    try { st = await lstat(p); } catch { return; }
    const prev = cache[rel];
    let pieces;
    if (prev && prev.size === st.size && prev.mtime === st.mtimeMs && prev.pieces.every((id) => have.has(id))) {
      pieces = prev.pieces;
      stats.reused++;
    } else {
      pieces = [];
      let fh;
      try { fh = await open(p, 'r'); } catch (e) { say(`\n  skipped ${rel}: ${e.code || e.message}`); return; }
      try {
        for (let off = 0; off < st.size; off += PIECE) {
          const len = Math.min(PIECE, st.size - off);
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, off);
          const id = mac(keys.mac, buf).toString('hex');
          if (!have.has(id)) {
            have.add(id);
            const blob = seal(keys.enc, buf);
            await c.request('PUT', s.bucket, `${s.prefix}/data/${id.slice(0, 2)}/${id}`, { body: blob, headers: { 'content-type': 'application/octet-stream' } });
            stats.newPieces++; stats.sentBytes += blob.length;
          }
          pieces.push(id);
          stats.bytes += len;
          progress();
        }
      } finally { await fh.close(); }
      stats.changed++;
    }
    entries.push({ p: rel, size: st.size, mtime: st.mtimeMs, mode: st.mode & 0o777, pieces });
    nextCache[rel] = { size: st.size, mtime: st.mtimeMs, pieces };
    stats.files++;
    progress();
  });
  progress(true);
  process.stderr.write('\n');

  entries.sort((a, b) => (a.p < b.p ? -1 : 1));
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const total = entries.reduce((n, e) => n + e.size, 0);
  const snap = { v: 1, id, time: new Date().toISOString(), host: hostname(), root: basename(root), files: entries.length, bytes: total, entries };
  await c.request('PUT', s.bucket, `${s.prefix}/snapshots/${id}`, { body: seal(keys.enc, Buffer.from(JSON.stringify(snap))) });
  await writeFile(cacheFile, JSON.stringify(nextCache));

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  say(`Snapshot ${id}: ${n(entries.length, 'file')}, ${fmt(total)}. ${stats.changed} new or changed, ${stats.reused} unchanged.`);
  say(`Sent ${n(stats.newPieces, 'encrypted piece')} (${fmt(stats.sentBytes)}) in ${secs}s. Stored on TapeRelay through ${s.endpoint}.`);
  if (s.trialExpires) say(`This is a free test key (until ${new Date(s.trialExpires).toDateString()}). Run Spool on your own circuit to keep backups for good.`);
  return { snapshot: id, ...stats, total };
}

async function readSnapshots(c, s, keys) {
  const objs = await listAll(c, s.bucket, `${s.prefix}/snapshots/`);
  return objs.map((o) => o.key.split('/').pop()).sort();
}

export async function list(opts = {}) {
  const s = await loadSettings(opts);
  const c = new S3Client({ endpoint: s.endpoint, accessKey: s.accessKey, secretKey: s.secretKey });
  const keys = await openRepo(c, s, { create: false });
  const ids = await readSnapshots(c, s, keys);
  if (!ids.length) return say('No snapshots yet.');
  for (const id of ids) {
    const snap = JSON.parse(open_(keys.enc, Buffer.from(await (await c.request('GET', s.bucket, `${s.prefix}/snapshots/${id}`)).arrayBuffer())).toString());
    console.log(`${id}  ${String(snap.files).padStart(6)} files  ${fmt(snap.bytes).padStart(10)}  ${snap.host}:${snap.root}`);
  }
}

export async function restore(dest, opts = {}) {
  const s = await loadSettings(opts);
  const c = new S3Client({ endpoint: s.endpoint, accessKey: s.accessKey, secretKey: s.secretKey });
  const keys = await openRepo(c, s, { create: false });
  const ids = await readSnapshots(c, s, keys);
  const id = opts.snapshot || ids[ids.length - 1];
  if (!id || !ids.includes(id)) throw new Error(id ? `No snapshot ${id}.` : 'No snapshots yet.');
  const snap = JSON.parse(open_(keys.enc, Buffer.from(await (await c.request('GET', s.bucket, `${s.prefix}/snapshots/${id}`)).arrayBuffer())).toString());
  const out = resolve(dest);
  const only = opts.path ? opts.path.replace(/^\/+/, '') : '';
  const todo = snap.entries.filter((e) => !only || e.p === only || e.p.startsWith(only + '/'));
  say(`Restoring ${todo.length} files from snapshot ${id} to ${out}`);
  let done = 0, bytes = 0;
  await pool(todo, 4, async (e) => {
    const target = join(out, ...e.p.split('/'));
    if (!target.startsWith(out + sep) && target !== out) throw new Error(`unsafe path in snapshot: ${e.p}`);
    await mkdir(dirname(target), { recursive: true });
    const fh = await open(target, 'w');
    try {
      for (const pid of e.pieces) {
        const blob = Buffer.from(await (await c.request('GET', s.bucket, `${s.prefix}/data/${pid.slice(0, 2)}/${pid}`)).arrayBuffer());
        const plain = open_(keys.enc, blob);
        if (!timingSafeEqual(mac(keys.mac, plain), Buffer.from(pid, 'hex'))) throw new Error(`piece ${pid} of ${e.p} does not match its name`);
        await fh.write(plain);
        bytes += plain.length;
      }
    } finally { await fh.close(); }
    await chmod(target, e.mode || 0o644).catch(() => {});
    await utimes(target, new Date(e.mtime), new Date(e.mtime)).catch(() => {});
    done++;
    if (process.stderr.isTTY) process.stderr.write(`\r  ${done}/${todo.length} files, ${fmt(bytes)}   `);
  });
  if (process.stderr.isTTY) process.stderr.write('\n');
  say(`Restored ${done} files (${fmt(bytes)}). Every piece was checked against its name before it was written.`);
  return { files: done, bytes };
}

export function schedule(folder) {
  const root = resolve(folder || '.');
  const node = process.execPath;
  const cli = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'cli.js');
  console.log('Runs every day at 02:30. The password comes from SPOOL_BACKUP_PASSWORD, so set it where the job can see it.\n');
  if (process.platform === 'win32') {
    console.log('Windows (run once in PowerShell):');
    console.log(`  setx SPOOL_BACKUP_PASSWORD "your password"`);
    console.log(`  schtasks /Create /SC DAILY /ST 02:30 /TN "Spool backup" /TR "\\"${node}\\" \\"${cli}\\" backup \\"${root}\\""`);
  } else {
    console.log('macOS / Linux (add with `crontab -e`):');
    console.log(`  30 2 * * * SPOOL_BACKUP_PASSWORD='your password' "${node}" "${cli}" backup "${root}" >> ~/.spool-backup/log.txt 2>&1`);
  }
}

export async function runBackupCli(args) {
  const opts = { exclude: [] };
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--endpoint') opts.endpoint = args[++i];
    else if (a === '--bucket') opts.bucket = args[++i];
    else if (a === '--prefix') opts.prefix = args[++i];
    else if (a === '--snapshot') opts.snapshot = args[++i];
    else if (a === '--path') opts.path = args[++i];
    else if (a === '--exclude') opts.exclude.push(args[++i]);
    else pos.push(a);
  }
  const [sub, arg] = pos;
  if (sub === 'list') return list(opts);
  if (sub === 'restore') return restore(arg || './spool-restore', opts);
  if (sub === 'schedule') return schedule(arg);
  if (!sub || sub === 'help') {
    say('usage: spool backup <folder> | spool backup list | spool backup restore <folder> [--snapshot id] [--path sub/dir] | spool backup schedule <folder>');
    say('options: --endpoint https://spoolhq.xyz  --bucket name  --prefix backups/laptop  --exclude name');
    return;
  }
  return backup(sub, opts);
}
