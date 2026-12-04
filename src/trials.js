// Self-serve test keys: one click on the website gives a visitor their own S3 keys and one private bucket, with a
// small quota and an expiry. A test key can only see and touch its own bucket. Keys live in the catalog, so they are
// sealed into the catalog checkpoint on TapeRelay and survive restarts. Expired test buckets are emptied and removed.
import { randomBytes } from 'node:crypto';

const MiB = 1 << 20;
const DAY = 86_400_000;

export class Trials {
  /** opts: { quota (bytes), days, max (active test keys), perIp (per 24 h), totalBytes (cap across all test keys) } */
  constructor(catalog, { quota = 100 * MiB, days = 7, max = 300, perIp = 3, totalBytes = 3 * 1024 * MiB } = {}) {
    this.catalog = catalog;
    Object.assign(this, { quota, days, max, perIp, totalBytes });
    this.recent = new Map(); // ip -> [timestamps]
  }

  static fromEnv(catalog, env = process.env) {
    if (/^(off|0|false|no)$/i.test(env.SPOOL_TRIALS || '')) return null;
    const num = (v, d) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
    return new Trials(catalog, {
      quota: num(env.SPOOL_TRIAL_MIB, 100) * MiB,
      days: num(env.SPOOL_TRIAL_DAYS, 7),
      max: num(env.SPOOL_TRIAL_MAX, 300),
      perIp: num(env.SPOOL_TRIAL_PER_IP, 3),
      totalBytes: num(env.SPOOL_TRIAL_TOTAL_GIB, 3) * 1024 * MiB,
    });
  }

  get(accessKey) { return this.catalog.trials.get(accessKey) || null; }
  secret(accessKey) { const t = this.get(accessKey); return t && t.expires > Date.now() ? t.secretKey : null; }
  active() { const now = Date.now(); return [...this.catalog.trials.values()].filter((t) => t.expires > now); }
  used(t) { return this.catalog.bucketBytes(t.bucket); }

  // Bytes of uploads that passed the quota check and are still streaming in. Clients send parts in parallel, and a part
  // only shows in bucketBytes once it has arrived, so without this ten parallel parts each saw the old total.
  reserve(bucket, bytes) {
    this.inflight ??= new Map();
    this.inflight.set(bucket, (this.inflight.get(bucket) || 0) + bytes);
    let done = false;
    return () => { if (done) return; done = true; this.inflight.set(bucket, Math.max(0, (this.inflight.get(bucket) || 0) - bytes)); };
  }

  /** Make a new test key, or throw { status, message } when limits are reached. */
  create(ip) {
    const now = Date.now();
    const times = (this.recent.get(ip) || []).filter((t) => now - t < DAY);
    if (times.length >= this.perIp) throw Object.assign(new Error('You already made test keys today. Use the ones you have, or try again tomorrow.'), { status: 429 });
    const active = this.active();
    if (active.length >= this.max) throw Object.assign(new Error('All test keys are taken right now. Please try again later.'), { status: 503 });
    const held = active.reduce((n, t) => n + this.used(t), 0);
    if (held + this.quota > this.totalBytes) throw Object.assign(new Error('Test storage is full right now. Please try again later.'), { status: 503 });
    let bucket;
    do bucket = `trial-${randomBytes(4).toString('hex')}`; while (this.catalog.bucket(bucket));
    const accessKey = 'SPTRIAL' + randomBytes(7).toString('hex').toUpperCase();
    const secretKey = randomBytes(30).toString('base64url');
    const t = { secretKey, bucket, quota: this.quota, created: now, expires: now + this.days * DAY };
    this.catalog.createBucket(bucket, 'private');
    this.catalog.trials.set(accessKey, t);
    this.catalog.save();
    times.push(now); this.recent.set(ip, times);
    return { accessKey, ...t };
  }

  /**
   * Throw an S3-style error for requests a test key may never make. For uploads, return the facts the upload rule
   * needs ({ keyActive, fitsQuota, sizeOk, ownBucket }); the gateway's rule (and its on-chain circuit) decides.
   */
  check(t, { method, bucket, key, query, headers, makeError }) {
    const upload = method === 'PUT' && !!key;
    if (t.expires <= Date.now() && !upload) throw makeError('AccessDenied', 'This test key has expired. Get a new one at the website.', 403);
    if (!bucket) return; // ListBuckets is filtered to the key's own bucket
    if (bucket !== t.bucket) throw makeError('AccessDenied', `A test key can only use its own bucket, ${t.bucket}.`, 403);
    if (!key && (method === 'PUT' || method === 'DELETE')) throw makeError('AccessDenied', 'Test keys come with one bucket that can\'t be created or deleted.', 403);
    const v4 = Number(query.get('X-Amz-Expires') || 0);                                   // SigV4: seconds from signing
    const v2 = query.has('Expires') ? Number(query.get('Expires')) - Date.now() / 1000 : 0; // SigV2: absolute unix time
    if (v4 > DAY / 1000 || v2 > DAY / 1000 + 60) throw makeError('AccessDenied', 'Links made with a test key can last at most 24 hours.', 403);
    const src = headers['x-amz-copy-source'];
    if (src) {
      const b = decodeURIComponent(String(src).replace(/^\//, '').split('/')[0]);
      if (b !== t.bucket) throw makeError('AccessDenied', 'A test key can only copy within its own bucket.', 403);
    }
    if (upload) {
      let incoming = Number(headers['x-amz-decoded-content-length'] ?? headers['content-length']);
      if (src) {
        const parts = decodeURIComponent(String(src).replace(/^\//, '').split('?')[0]).split('/');
        incoming = this.catalog.bucket(parts[0])?.objects.get(parts.slice(1).join('/'))?.size ?? 0;
      }
      const sizeOk = Number.isFinite(incoming) && incoming >= 0 && incoming <= t.quota;
      // An object being overwritten, or a part being sent again, is replaced, so its old size doesn't count twice.
      const replaced = query.has('uploadId')
        ? this.catalog.uploads?.get(query.get('uploadId'))?.parts.get(Number(query.get('partNumber')))?.size || 0
        : this.catalog.bucket(bucket)?.objects.get(key)?.size || 0;
      const inflight = this.inflight?.get(t.bucket) || 0;
      return { lengthKnown: Number.isFinite(incoming), incoming, keyActive: t.expires > Date.now(), sizeOk, fitsQuota: sizeOk && this.used(t) + inflight - replaced + incoming <= t.quota, ownBucket: bucket === t.bucket, quota: t.quota };
    }
    return null;
  }

  /** Empty and remove expired test buckets. Returns hashes no longer used by anything. */
  expire() {
    const now = Date.now();
    const freed = [];
    for (const [ak, t] of this.catalog.trials) {
      if (t.expires > now) continue;
      const b = this.catalog.bucket(t.bucket);
      if (b) {
        for (const key of [...b.objects.keys()]) freed.push(...(this.catalog.removeEntry(t.bucket, key)?.freed || []));
        for (const [id, u] of this.catalog.uploads) if (u.bucket === t.bucket) this.catalog.uploads.delete(id);
        this.catalog.deleteBucket(t.bucket);
      }
      this.catalog.trials.delete(ak);
      const ev = this.catalog.events;
      for (let i = ev.length - 1; i >= 0; i--) if (ev[i].bucket === t.bucket) ev.splice(i, 1);
    }
    if (freed.length) this.catalog.save();
    return freed;
  }
}
