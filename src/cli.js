#!/usr/bin/env node
// spool serve [--port 9000] [--data ./.spool] [--backend local|taperelay|public] [--host 0.0.0.0]
import { parseArgs } from 'node:util';
import { resolve, join } from 'node:path';
import { loadConfig } from './config.js';
import { Catalog } from './catalog.js';
import { Spool } from './server.js';
import { LocalBackend } from './backends/local.js';
import { Checkpointer, restoreCatalog, POINTER as CATALOG_POINTER } from './checkpoint.js';
import { Keeper } from './keeper.js';
import { writeFile, stat } from 'node:fs/promises';

if (process.argv[2] === 'backup') {
  // Its own flags, so it runs before the server's option parser.
  const { runBackupCli } = await import('./backup.js');
  try { await runBackupCli(process.argv.slice(3)); process.exit(0); } catch (e) { console.error(`spool backup: ${e.message}`); process.exit(1); }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: process.env.SPOOL_PORT || process.env.PORT || '9000' },
    host: { type: 'string', default: process.env.SPOOL_HOST || '0.0.0.0' },
    data: { type: 'string', default: process.env.SPOOL_DATA || './.spool' },
    backend: { type: 'string', default: process.env.SPOOL_BACKEND || 'local' },
    domain: { type: 'string', default: process.env.SPOOL_DOMAIN || '' },
    quiet: { type: 'boolean', default: false },
    nodes: { type: 'string', default: process.env.SPOOL_DEVNODES || '3' },
    force: { type: 'boolean', default: false },
    'keeper-minutes': { type: 'string', default: process.env.SPOOL_KEEPER_MINUTES || '30' },
    'checkpoint-seconds': { type: 'string', default: process.env.SPOOL_CHECKPOINT_SECONDS || '60' },
  },
});

const cmd = positionals[0] || 'serve';
if (cmd === 'settler-key') {
  // A fresh wallet that only pays gas for collecting x402 payments. Printed here, on your machine, and nowhere else.
  const { randomBytes } = await import('node:crypto');
  const { addressOfKey } = await import('./settle.js');
  const key = randomBytes(32).toString('hex');
  console.log(`Settler wallet address: ${addressOfKey(key)}`);
  console.log(`Private key (set it as SPOOL_SETTLER_KEY on your server, then close this window): ${key}`);
  console.log('Send it a little OKB on X Layer for gas: 0.0002 OKB pays for about a hundred collections.');
  process.exit(0);
} else if (cmd === 'mcp') {
  // MCP over stdio: nothing else may write to stdout.
  const { runMcp } = await import('./mcp.js');
  await runMcp();
} else {
if (cmd === 'dev') values.backend = 'devnode';
const dataDir = resolve(values.data);
const cfg = await loadConfig(dataDir);

if (cmd === 'keys') {
  for (const k of cfg.keys) console.log(`${k.accessKey}  ${k.secretKey}  (${k.note})`);
  process.exit(0);
}

if (!['serve', 'dev', 'restore'].includes(cmd)) {
  console.error(`unknown command: ${cmd}\nusage: spool serve | spool dev | spool keys | spool restore | spool backup | spool settler-key`);
  process.exit(1);
}

let spoolDevNodes = null;
async function makeBackend(kind) {
  if (kind === 'local') return new LocalBackend(join(dataDir, 'store')).init();
  if (kind === 'taperelay') {
    const { TapeRelayBackend } = await import('./backends/taperelay.js');
    return TapeRelayBackend.fromEnv(dataDir);
  }
  if (kind === 'devnode') {
    // A local TapeRelay-compatible node plus a throwaway circuit key: the full TapeRelay code path, no tokens needed.
    const { DevNode } = await import('./devnode.js');
    const { TapeRelayBackend } = await import('./backends/taperelay.js');
    const count = Math.max(1, Math.min(5, Number(values.nodes)));
    const base = Number(process.env.SPOOL_DEVNODE_PORT || 4246);
    const nodes = [];
    for (let i = 1; i <= count; i++) {
      const name = `dev${i}.spool.local:4246`;
      const node = await new DevNode(join(dataDir, `devnode${i}`), { name }).init();
      const { port } = await node.listen(base + i - 1);
      nodes.push({ name, port, node });
    }
    spoolDevNodes = nodes;
    return TapeRelayBackend.forDevNode({ dataDir, nodes });
  }
  throw new Error(`unknown backend ${kind}`);
}

const backend = await makeBackend(values.backend);
const masterKey = Buffer.from(cfg.masterKey, 'base64');

if (cmd === 'restore') {
  const target = join(dataDir, 'catalog.json');
  const exists = await stat(target).then(() => true, () => false);
  if (exists && !values.force) { console.error(`${target} already exists. Use --force to overwrite it.`); process.exit(1); }
  const { ref, json } = await restoreCatalog({ backend, masterKey });
  await writeFile(target, json);
  const snap = JSON.parse(json);
  const n = Object.values(snap.buckets || {}).reduce((a, b) => a + Object.keys(b.objects || {}).length, 0);
  console.log(`Restored the catalog from checkpoint ${ref.slice(0, 16)}…: ${Object.keys(snap.buckets || {}).length} buckets, ${n} objects. Start the gateway with \`spool serve\`.`);
  process.exit(0);
}

const catalogFile = join(dataDir, 'catalog.json');
let restoredFrom = null;
if (!(await stat(catalogFile).then(() => true, () => false)) && backend.readPointer && cmd === 'serve') {
  // Fresh machine (or a host with an ephemeral disk): rebuild the catalog from the checkpoint on TapeRelay.
  try {
    const { ref, json } = await restoreCatalog({ backend, masterKey });
    await writeFile(catalogFile, json);
    restoredFrom = { ref, at: Date.now() };
    console.log(`Restored the catalog from TapeRelay checkpoint ${ref.slice(0, 16)}…`);
  } catch (e) {
    console.log(`No catalog checkpoint restored (${e.message}); starting empty.`);
  }
}
const catalog = await new Catalog(catalogFile).load();
const spool = new Spool({
  backend, catalog, dataDir,
  credentials: new Map(cfg.keys.map((k) => [k.accessKey, k.secretKey])),
  readOnlyKeys: new Set(cfg.keys.filter((k) => k.readOnly).map((k) => k.accessKey)),
  demoKey: (() => { const d = cfg.keys.find((k) => k.readOnly); return d ? { accessKey: d.accessKey, secretKey: d.secretKey } : null; })(),
  masterKey,
  region: cfg.region,
  baseDomain: values.domain || undefined,
  log: values.quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a),
});
// Spool's upload rule: load the circuit taped out on X Layer (recorded in the catalog, or SPOOL_POLICY=0xprocessor:id).
{
  const fromEnv = (process.env.SPOOL_POLICY || '').match(/^(0x[0-9a-fA-F]{40}):(\d+)$/);
  const at = fromEnv ? { circuits: fromEnv[1], id: Number(fromEnv[2]) } : catalog.policy;
  if (at) {
    spool.policy.load(at).then((d) => console.log(`Upload rule: circuit #${d.circuit.id} on ${d.circuit.circuits}, all ${d.vectorsChecked} answers match`))
      .catch((e) => { spool.policy.error = e.message; console.error('Upload rule circuit could not be loaded, using the plain rule only:', e.message); });
  }
}
const { Trials } = await import('./trials.js');
spool.trials = Trials.fromEnv(catalog);
if (spool.trials) {
  console.log(`Test keys on: ${Math.round(spool.trials.quota / (1 << 20))} MiB for ${spool.trials.days} days, up to ${spool.trials.max} at a time (SPOOL_TRIALS=off to disable)`);
  setInterval(() => spool.expireTrials(), 10 * 60_000).unref();
  spool.expireTrials();
}
const { Accounts } = await import('./accounts.js');
spool.accounts = Accounts.fromEnv(catalog);
if (spool.accounts) {
  console.log(`Hosted accounts on: ${Math.round(spool.accounts.freeBytes / 2 ** 30)} GB free each (SPOOL_HOSTED=off to disable)`);
  // Storage above the free allowance is charged from each account's balance, a little every hour.
  setInterval(() => spool.accounts.bill(), 60 * 60_000).unref();
}
// Watch how full the circuit is on each TapeRelay server, so uploads stop cleanly before a server runs out of space.
spool.refreshCapacity();
setInterval(() => spool.refreshCapacity(), 2 * 60_000).unref();
const { X402 } = await import('./x402.js');
spool.x402 = X402.fromEnv(dataDir);
if (spool.x402) {
  const { Settler } = await import('./settle.js');
  const { USDT0 } = await import('./x402.js');
  spool.settler = Settler.fromEnv(USDT0, values.quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a));
  if (spool.settler) {
    const bal = await spool.settler.balance().catch(() => null);
    const dropped = await spool.settler.reconcile(catalog.payments).catch(() => 0);
    if (dropped) { console.log(`Dropped ${dropped} self-payment(s) from the payment count`); catalog.save(); }
    console.log(`x402 payments are collected on X Layer; gas paid by ${spool.settler.address} (${bal === null ? '?' : (Number(bal) / 1e18).toFixed(6)} OKB)`);
  }
}
if (spool.x402) console.log(`x402 payments on: bucket "${spool.x402.bucket}", ${spool.x402.perMiB} USDT0 per MiB to ${spool.x402.payTo}${spool.x402.okx ? ', settled through OKX' : ''}`);
spool.checkpoints = await new Checkpointer({
  catalog, backend, masterKey, dataDir, intervalMs: Number(values['checkpoint-seconds']) * 1000,
  decisions: spool.decisions, rule: () => { const p = spool.policy.describe(); return { circuit: p.circuit, version: p.version, netlistKeccak: p.netlistKeccak }; },
  log: values.quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a),
}).init();
spool.checkpoints.restoredFrom = restoredFrom;
// Hosts like Render start the new copy of the gateway before stopping the old one, and the old one stores its last
// changes as it stops. For the first few minutes, pick up that final checkpoint if this copy has changed nothing yet.
if (restoredFrom && backend.readPointer) {
  const bootAt = Date.now();
  let seen = restoredFrom.ref;
  const handover = setInterval(async () => {
    if (Date.now() - bootAt > 180_000) return clearInterval(handover);
    try {
      const ref = await backend.readPointer(CATALOG_POINTER);
      if (!ref || ref === seen || spool.checkpoints.history.some((h) => h.ref === ref)) return;
      seen = ref;
      if (catalog.changedAt > bootAt) { console.log('A newer checkpoint appeared, but this gateway already has changes of its own; keeping them.'); return; }
      const { json } = await restoreCatalog({ backend, masterKey });
      await writeFile(catalogFile, json);
      catalog.reset(); await catalog.load();
      restoredFrom = { ref, at: Date.now() }; spool.checkpoints.restoredFrom = restoredFrom;
      console.log(`Picked up the previous gateway's final checkpoint ${ref.slice(0, 16)}…`);
    } catch { /* try again next time */ }
  }, 10_000);
  handover.unref?.();
}
spool.keeper = new Keeper({
  catalog, backend, checkpoints: spool.checkpoints, intervalMs: Number(values['keeper-minutes']) * 60_000,
  log: values.quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a), note: (t, d) => spool.note(t, d),
}).start();
const addr = await spool.listen(Number(values.port), values.host);
// Render's free plan puts a service to sleep after 15 minutes without outside requests, and GitHub's
// scheduled pings can run hours late. Render sets RENDER_EXTERNAL_URL, so call our own public address
// every 10 minutes: the request comes back in through Render's front door, which counts as a visit.
// Set SPOOL_SELF_PING_URL to another address, or to an empty string to turn this off.
const selfUrl = process.env.SPOOL_SELF_PING_URL ?? process.env.RENDER_EXTERNAL_URL;
if (selfUrl) {
  const ping = () => fetch(new URL('/_spool/health', selfUrl), { signal: AbortSignal.timeout(20_000) }).catch(() => {});
  setInterval(ping, 10 * 60_000).unref();
}
const k = cfg.keys[0];
console.log(`
  Spool is listening on http://${values.host === '0.0.0.0' ? 'localhost' : values.host}:${addr.port}
  backend: ${JSON.stringify(backend.describe())}

  AWS_ACCESS_KEY_ID=${k.accessKey}
  AWS_SECRET_ACCESS_KEY=${cfg.created ? k.secretKey : '(run `spool keys` to show)'}
  AWS_ENDPOINT_URL=http://localhost:${addr.port}
`);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await catalog.save();
    await spool.checkpoints.flush().catch(() => {});
    process.exit(0);
  });
}
}
