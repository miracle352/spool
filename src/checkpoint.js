// Catalog checkpoints: the bucket catalog is periodically encrypted and stored on TapeRelay itself, and a signed
// pointer named "spool-catalog" on the circuit points at the latest copy. With only config.json (keys + master key),
// `spool restore` rebuilds a gateway on a new machine: no database to run or back up.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

const MAGIC = Buffer.from('SPOOLCK1');
export const POINTER = 'spool-catalog';
const DECISIONS_POINTER = 'spool-decisions';

function key(master, salt) { return Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('spool/catalog/v1'), 32)); }

export function sealCatalog(master, json) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(master, salt), iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(json), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, c.getAuthTag()]);
}

export function openCatalog(master, blob) {
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error('not a Spool catalog checkpoint');
  const salt = blob.subarray(8, 24), iv = blob.subarray(24, 36);
  const d = createDecipheriv('aes-256-gcm', key(master, salt), iv);
  d.setAAD(MAGIC);
  d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(36, blob.length - 16)), d.final()]).toString('utf8');
}

async function* once(buf) { yield buf; }

export class Checkpointer {
  constructor({ catalog, backend, masterKey, dataDir, intervalMs = 60_000, keep = 3, log = () => {}, decisions = null, rule = () => null }) {
    Object.assign(this, { catalog, backend, masterKey, intervalMs, keep, log, decisions, rule });
    this.decisionCopies = [];
    this.file = join(dataDir, 'checkpoints.json');
    this.history = [];
    this.lastSaved = 0;
    this.lastError = null;
  }

  async init() {
    try { this.history = JSON.parse(await readFile(this.file, 'utf8')); } catch { this.history = []; }
    this.timer = setInterval(() => this.maybeRun(), this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() { clearInterval(this.timer); }

  latest() { return this.history[this.history.length - 1] || null; }

  async maybeRun() {
    if (this.running || this.catalog.changedAt <= this.lastSaved) return;
    await this.run().catch((e) => { this.lastError = e.message; this.log('checkpoint failed', e.message); });
  }

  async run() {
    this.running = true;
    try {
      const started = Date.now();
      const blob = sealCatalog(this.masterKey, JSON.stringify(this.catalog.snapshot()));
      const stored = await this.backend.put(once(blob), { name: 'spool-catalog', contentType: 'application/octet-stream' });
      let pointer = null;
      if (this.backend.publishPointer) pointer = await this.backend.publishPointer(POINTER, stored.ref);
      this.history.push({ ref: stored.ref, objects: stored.objects, at: started, bytes: blob.length, pointer });
      this.lastSaved = started;
      this.lastError = null;
      // Keep the last few checkpoints; release older ones (their objects are unique to them).
      while (this.history.length > this.keep) {
        const old = this.history.shift();
        await this.backend.release(old.objects).catch(() => {});
      }
      await writeFile(this.file + '.tmp', JSON.stringify(this.history));
      await rename(this.file + '.tmp', this.file);
      this.log(`catalog checkpoint stored on ${this.backend.kind}: ${stored.ref.slice(0, 12)}… (${blob.length} bytes)`);
      await this.publishDecisions().catch((e) => this.log('decision log copy failed', e.message));
      return this.latest();
    } finally {
      this.running = false;
    }
  }
}

/** On shutdown: wait for a checkpoint in progress, then store any change made since. */
Checkpointer.prototype.flush = async function flush() {
  for (let i = 0; this.running && i < 200; i++) await new Promise((r) => setTimeout(r, 100));
  if (this.catalog.changedAt > this.lastSaved) await this.run();
};

/** A plain, public copy of the upload decision log on TapeRelay, behind the signed "spool-decisions" pointer. */
Checkpointer.prototype.publishDecisions = async function publishDecisions() {
  const log = this.decisions;
  if (!log || !log.state.n || log.published?.n === log.state.n) return;
  const v = log.view();
  const body = Buffer.from(JSON.stringify({ kind: 'spool-decisions', v: 1, rule: this.rule(), n: v.n, head: v.head, entries: v.entries }));
  const stored = await this.backend.put(once(body), { name: 'spool-decisions.json', contentType: 'application/json' });
  let pointer = null;
  if (this.backend.publishPointer) pointer = await this.backend.publishPointer(DECISIONS_POINTER, stored.ref);
  log.published = { ref: stored.ref, n: v.n, head: v.head, at: Date.now(), bytes: body.length, pointer: DECISIONS_POINTER, pointerVersion: pointer?.version ?? null };
  this.decisionCopies.push(stored);
  while (this.decisionCopies.length > 2) await this.backend.release(this.decisionCopies.shift().objects).catch(() => {});
  this.log(`decision log copy stored on ${this.backend.kind}: ${stored.ref.slice(0, 12)}… (${v.n} decisions)`);
};

/** Fetch and decrypt the newest catalog checkpoint. Returns the catalog JSON text. */
export async function restoreCatalog({ backend, masterKey }) {
  const ref = await backend.readPointer(POINTER);
  if (!ref) throw new Error('no catalog checkpoint pointer found on this circuit');
  const parts = [];
  for await (const c of backend.read(ref)) parts.push(c);
  return { ref, json: openCatalog(masterKey, Buffer.concat(parts)) };
}
