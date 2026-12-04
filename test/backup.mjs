// spool backup end to end: back up a folder, back it up again unchanged, change one file, restore both snapshots,
// and check that the gateway's store never holds the plain text.
// usage: node test/backup.mjs <endpoint> <accessKey> <secretKey> <gateway data dir>
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { S3Client } from '../src/s3client.js';

const [endpoint, ak, sk, dataDir] = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), 'spool-backup-'));
const src = join(work, 'src');
mkdirSync(join(src, 'docs', 'deep'), { recursive: true });
const marker = 'plain-text-marker-' + randomBytes(6).toString('hex');
writeFileSync(join(src, 'docs', 'note.txt'), `${marker}\n`.repeat(50));
writeFileSync(join(src, 'docs', 'deep', 'big.bin'), randomBytes(9 * 1024 * 1024 + 123));
writeFileSync(join(src, 'empty.txt'), '');

const bucket = 'backup-test';
await new S3Client({ endpoint, accessKey: ak, secretKey: sk }).request('PUT', bucket, '');
const env = { ...process.env, HOME: join(work, 'home'), USERPROFILE: join(work, 'home'), SPOOL_ACCESS_KEY: ak, SPOOL_SECRET_KEY: sk, SPOOL_BACKUP_BUCKET: bucket, SPOOL_BACKUP_PASSWORD: 'test password 123' };
mkdirSync(env.HOME);
const spool = (...a) => execFileSync(process.execPath, ['src/cli.js', 'backup', ...a, '--endpoint', endpoint, '--prefix', 'backups/test'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let ok = true;
const check = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (!cond) ok = false; };
const same = (a, b) => readFileSync(a).equals(readFileSync(b));

spool(src);
spool(src);
appendFileSync(join(src, 'docs', 'note.txt'), 'one more line\n');
spool(src);
const snaps = spool('list').trim().split('\n').map((l) => l.split(/\s+/)[0]);
check(snaps.length === 3, `three snapshots listed (${snaps.length})`);

spool('restore', join(work, 'latest'));
check(same(join(src, 'docs', 'deep', 'big.bin'), join(work, 'latest', 'docs', 'deep', 'big.bin')), '9 MiB file restored byte for byte (two pieces)');
check(same(join(src, 'docs', 'note.txt'), join(work, 'latest', 'docs', 'note.txt')), 'changed file restored at its latest version');
check(statSync(join(work, 'latest', 'empty.txt')).size === 0, 'empty file restored');

spool('restore', join(work, 'first'), '--snapshot', snaps[0], '--path', 'docs/note.txt');
check(!readFileSync(join(work, 'first', 'docs', 'note.txt'), 'utf8').includes('one more line'), 'first snapshot restores the older version');

let wrong = false;
try { execFileSync(process.execPath, ['src/cli.js', 'backup', 'list', '--endpoint', endpoint, '--prefix', 'backups/test'], { env: { ...env, SPOOL_BACKUP_PASSWORD: 'nope nope' }, stdio: 'pipe' }); } catch { wrong = true; }
check(wrong, 'wrong password refused');

if (dataDir) {
  let leaked = false;
  const scan = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isDirectory()) scan(p); else if (statSync(p).size < 64 * 1024 * 1024 && readFileSync(p).includes(marker)) leaked = true; } };
  scan(dataDir);
  check(!leaked, 'gateway storage holds no plain text');
}
process.exit(ok ? 0 : 1);
