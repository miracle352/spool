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
  // Hosted deployments pass the whole config.json in one variable (base64 or raw JSON), so no file has to be uploaded.
  if (process.env.SPOOL_CONFIG) {
    const raw = process.env.SPOOL_CONFIG.trim();
    const cfg = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    return withDemoKey({ ...cfg, file: '(SPOOL_CONFIG)', created: false });
  }
  try {
    return withDemoKey({ ...JSON.parse(await readFile(file, 'utf8')), file, created: false });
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
  return withDemoKey({ ...cfg, file, created: true });
}

/** SPOOL_DEMO_KEY="ACCESS:SECRET" adds a read-only key, e.g. for judges or a public demo. */
function withDemoKey(cfg) {
  const d = process.env.SPOOL_DEMO_KEY;
  if (d && d.includes(':')) {
    const i = d.indexOf(':');
    cfg.keys = [...cfg.keys, { accessKey: d.slice(0, i), secretKey: d.slice(i + 1), note: 'demo', readOnly: true }];
  }
  return cfg;
}
