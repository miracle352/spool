// The bucket catalog: bucket -> key -> object entry, plus a reference count for every stored object (chunk or
// manifest). TapeRelay stores identical chunks once per container, so deleting one file naively can release chunks
// another file still uses. The refcounts make every delete safe: an object is released only when nothing points at it.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class Catalog {
  constructor(file) {
    this.file = file;
    this.buckets = new Map(); // name -> { created, objects: Map(key -> entry) }
    this.refs = new Map();    // object hash -> count
    this.uploads = new Map(); // uploadId -> { bucket, key, created, meta, parts: Map }
    this.trials = new Map();  // accessKey -> { secretKey, bucket, quota, created, expires } (self-serve test keys)
    this.accounts = new Map(); // account id -> hosted account (see accounts.js)
    this.reports = [];        // reports about public files: { t, bucket, key, reason, contact }
    this.policy = null;       // { circuits, id, processor, tx } of the upload rule taped out on X Layer
    this.events = [];         // recent activity shown in the console, kept across restarts
    this.decisions = null;    // the chained log of upload decisions (see decisions.js)
    this.payments = null;     // x402 payments collected on X Layer: { collected, atomic, last: [{ t, amount, transaction }] }
    this.saving = null;
    this.dirty = false;
    this.changedAt = 0;
  }

  /** Forget everything in memory, so load() can read a newer copy in place. */
  reset() {
    this.buckets.clear(); this.refs.clear(); this.uploads.clear(); this.trials.clear(); this.accounts.clear(); this.reports = [];
    this.policy = null; this.decisions = null; this.payments = null;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      for (const [name, b] of Object.entries(data.buckets || {})) {
        this.buckets.set(name, { created: b.created, policy: b.policy || 'private', objects: new Map(Object.entries(b.objects || {})) });
      }
      for (const [ak, t] of Object.entries(data.trials || {})) this.trials.set(ak, t);
      for (const [id, a] of Object.entries(data.accounts || {})) this.accounts.set(id, a);
      if (Array.isArray(data.reports)) this.reports = data.reports.slice(-300);
      this.policy = data.policy || null;
      if (data.decisions?.entries) this.decisions = data.decisions;
      if (data.payments) this.payments = data.payments;
      if (Array.isArray(data.events)) this.events.splice(0, this.events.length, ...data.events.slice(-200));
      for (const [id, u] of Object.entries(data.uploads || {})) this.uploads.set(id, { ...u, parts: new Map(Object.entries(u.parts || {}).map(([n, p]) => [Number(n), p])) });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    this.rebuildRefs();
    return this;
  }

  rebuildRefs() {
    this.refs.clear();
    for (const b of this.buckets.values()) for (const e of b.objects.values()) this.addRefs(e.objects);
  }

  addRefs(hashes) { for (const h of new Set(hashes)) this.refs.set(h, (this.refs.get(h) || 0) + 1); }

  /** Decrement and return the hashes that are no longer referenced by any object. */
  dropRefs(hashes) {
    const freed = [];
    for (const h of new Set(hashes)) {
      const n = (this.refs.get(h) || 0) - 1;
      if (n <= 0) { this.refs.delete(h); freed.push(h); } else this.refs.set(h, n);
    }
    return freed;
  }

  isReferenced(h) { return this.refs.has(h); }

  snapshot() {
    const buckets = {};
    for (const [name, b] of this.buckets) buckets[name] = { created: b.created, policy: b.policy, objects: Object.fromEntries(b.objects) };
    const uploads = {};
    for (const [id, u] of this.uploads) uploads[id] = { ...u, parts: Object.fromEntries(u.parts) };
    return { v: 1, savedAt: Date.now(), buckets, uploads, trials: Object.fromEntries(this.trials), accounts: Object.fromEntries(this.accounts), reports: this.reports.slice(-300), policy: this.policy, events: this.events.slice(-200), decisions: this.decisions, payments: this.payments };
  }

  /** Debounced atomic save. */
  save() {
    this.dirty = true;
    this.changedAt = Date.now();
    if (this.saving) return this.saving;
    this.saving = (async () => {
      while (this.dirty) {
        this.dirty = false;
        await mkdir(dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, JSON.stringify(this.snapshot()));
        await rename(tmp, this.file);
      }
      this.saving = null;
    })();
    return this.saving;
  }

  bucket(name) { return this.buckets.get(name); }

  /** Bytes held by a bucket: its objects plus parts of unfinished multipart uploads. */
  bucketBytes(name) {
    let n = 0;
    for (const e of this.buckets.get(name)?.objects.values() || []) n += e.size || 0;
    for (const u of this.uploads.values()) if (u.bucket === name) for (const p of u.parts.values()) n += p.size || 0;
    return n;
  }

  createBucket(name, policy = 'private') {
    if (this.buckets.has(name)) return false;
    this.buckets.set(name, { created: Date.now(), policy, objects: new Map() });
    this.save();
    return true;
  }

  deleteBucket(name) { this.buckets.delete(name); this.save(); }

  /** Returns hashes freed by replacing an existing entry. */
  putEntry(bucket, key, entry) {
    const b = this.buckets.get(bucket);
    const old = b.objects.get(key);
    this.addRefs(entry.objects);
    b.objects.set(key, entry);
    const freed = old ? this.dropRefs(old.objects) : [];
    this.save();
    return freed;
  }

  removeEntry(bucket, key) {
    const b = this.buckets.get(bucket);
    const old = b?.objects.get(key);
    if (!old) return null;
    b.objects.delete(key);
    const freed = this.dropRefs(old.objects);
    this.save();
    return { entry: old, freed };
  }

  /**
   * Attach a TapeRelay share copy to an entry. Its objects join the entry's own, so the keeper checks and repairs them
   * and they are released when the file is deleted or overwritten.
   */
  attachShare(bucket, key, share, objects) {
    const e = this.buckets.get(bucket)?.objects.get(key);
    if (!e) return false;
    this.addRefs(objects);
    const freed = e.share?.objects ? this.dropRefs(e.share.objects) : [];
    e.objects = [...e.objects.filter((h) => !e.share?.objects?.includes(h)), ...objects];
    e.share = { ...share, objects };
    this.save();
    return freed;
  }

  /** S3 ListObjects semantics over sorted keys. */
  list(bucket, { prefix = '', delimiter = '', startAfter = '', maxKeys = 1000 }) {
    const b = this.buckets.get(bucket);
    const keys = [...b.objects.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort();
    const contents = [];
    const prefixes = new Set();
    let truncated = false;
    let last = '';
    for (const k of keys) {
      let p = null;
      if (delimiter) {
        const i = k.indexOf(delimiter, prefix.length);
        if (i >= 0) p = k.slice(0, i + delimiter.length);
      }
      if (p !== null && (p <= startAfter || prefixes.has(p))) continue;
      if (contents.length + prefixes.size >= maxKeys) { truncated = true; break; }
      if (p !== null) { prefixes.add(p); last = p; continue; }
      contents.push([k, b.objects.get(k)]);
      last = k;
    }
    // When the next key belongs to a prefix we already rolled up, skip past it on the next page.
    return { contents, prefixes: [...prefixes], truncated, next: last };
  }

  stats() {
    let objects = 0, bytes = 0;
    for (const b of this.buckets.values()) for (const e of b.objects.values()) { objects++; bytes += e.size; }
    return { buckets: this.buckets.size, objects, bytes, storedObjects: this.refs.size };
  }
}
