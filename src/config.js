// Spool configuration: credentials and the master key live in <data>/config.json (created on first run, mode 600).
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function accessKeyId() {
  const b = randomBytes(16);
  return 'SPOOL' + [...b].map((x) => ALNUM[x % ALNUM.length]).join('');
}

export async function loadConfig(dataDir) {
  const file = join(dataDir, 'config.json');
  await mkdir(dataDir, { recursive: true });
  try {
    return { ...JSON.parse(await readFile(file, 'utf8')), file, created: false };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const cfg = {
    v: 1,
    keys: [{ accessKey: accessKeyId(), secretKey: randomBytes(30).toString('base64url'), note: 'default' }],
    masterKey: randomBytes(32).toString('base64'),
    region: 'us-east-1',
  };
  await writeFile(file, JSON.stringify(cfg, null, 2));
  await chmod(file, 0o600);
  return { ...cfg, file, created: true };
}
