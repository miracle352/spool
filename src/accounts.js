// Hosted accounts: anyone can sign up on the website and get their own S3 keys for spoolhq.xyz, with no email and no
// wallet. An account owns the buckets it creates (public or private) and nothing else. The first few GB are free; past
// that, the account tops up a balance in USD₮0 on X Layer and storage is charged by the hour from it. When an account
// is over its limit with nothing left to pay with, new uploads stop; reading and deleting keep working and nothing is
// removed. Accounts live in the catalog, so they are sealed into the catalog checkpoint on TapeRelay with everything else.
import { randomBytes } from 'node:crypto';

export const GB = 1024 ** 3;
const DAY = 86_400_000;
const MONTH = 30 * DAY;
const BUCKET_RE = /^(?!\d+\.\d+\.\d+\.\d+$)(?!xn--)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

/** USD₮0 has 6 decimals. "1.5" -> 1500000n */
export function toAtomic(usdt) {
  const s = String(usdt).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
}
export const fromAtomic = (a) => {
  const n = BigInt(a), neg = n < 0n, v = neg ? -n : n;
  return `${neg ? '-' : ''}${v / 1_000_000n}.${String(v % 1_000_000n).padStart(6, '0')}`;
};

export class Accounts {
  /**
   * opts: { freeBytes, pricePerGBMonth (USD₮0 string), perIp (sign-ups per visitor per day), max (accounts),
   *         freeTotalBytes (cap on free storage across all accounts), maxBuckets, maxKeys }
   */
  constructor(catalog, opts = {}) {
    this.catalog = catalog;
    this.freeBytes = opts.freeBytes ?? 2 * GB;
    this.price = toAtomic(opts.pricePerGBMonth ?? '0.06'); // atomic USD₮0 per GB per month
    this.perIp = opts.perIp ?? 3;
    this.max = opts.max ?? 2000;
    this.freeTotalBytes = opts.freeTotalBytes ?? 200 * GB;
    this.maxBuckets = opts.maxBuckets ?? 20;
    this.maxKeys = opts.maxKeys ?? 5;
    this.recent = new Map(); // ip -> [timestamps]
    this.inflight = new Map(); // account id -> bytes still streaming in
    this.reindex();
  }

  static fromEnv(catalog, env = process.env) {
    if (/^(off|0|false|no)$/i.test(env.SPOOL_HOSTED || '')) return null;
    const num = (v, d) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
    return new Accounts(catalog, {
      freeBytes: Math.floor(num(env.SPOOL_HOSTED_FREE_GB, 2) * GB),
      pricePerGBMonth: env.SPOOL_HOSTED_USDT_PER_GB_MONTH || '0.06',
      perIp: num(env.SPOOL_HOSTED_PER_IP, 3),
      max: num(env.SPOOL_HOSTED_MAX, 2000),
      freeTotalBytes: num(env.SPOOL_HOSTED_FREE_TOTAL_GB, 200) * GB,
    });
  }

  // ---------- lookups ----------
  /** Rebuild the key and bucket indexes (after a load or a restore). */
  reindex() {
    this.keyIndex = new Map();
    this.bucketIndex = new Map();
    for (const a of this.catalog.accounts.values()) {
      for (const ak of Object.keys(a.keys)) this.keyIndex.set(ak, a.id);
      for (const b of a.buckets) this.bucketIndex.set(b, a.id);
    }
  }

  get(id) { return this.catalog.accounts.get(id) || null; }

  byKey(ak) {
    if (!ak) return null;
    let id = this.keyIndex.get(ak);
    if (id === undefined) { this.reindex(); id = this.keyIndex.get(ak); }
    const a = id && this.get(id);
    return a && a.keys[ak] ? a : null;
  }

  secret(ak) {
    const a = this.byKey(ak);
    return a && !a.suspended ? a.keys[ak].secretKey : null;
  }

  ownerOf(bucket) {
    if (!bucket) return null;
    const id = this.bucketIndex.get(bucket);
    const a = id && this.get(id);
    if (a && a.buckets.includes(bucket)) return a;
    // The catalog can be replaced under us (a restore or handover), so fall back to a scan before saying "nobody".
    for (const x of this.catalog.accounts.values()) if (x.buckets.includes(bucket)) { this.reindex(); return x; }
    return null;
  }

  used(a) { return a.buckets.reduce((n, b) => n + this.catalog.bucketBytes(b), 0); }

  /** An account's free allowance: what it signed up with, or the gateway's current one if that has been raised since. */
  free(a) { return Math.max(a.freeBytes || 0, this.freeBytes); }

  /** What the account may hold right now: the free allowance plus whatever its balance pays for one month. */
  limit(a) {
    const bal = BigInt(a.balance);
    const paid = bal > 0n && this.price > 0n ? Number((bal * BigInt(GB)) / this.price) : 0;
    return this.free(a) + paid;
  }

  reserve(a, bytes) {
    this.inflight.set(a.id, (this.inflight.get(a.id) || 0) + bytes);
    let done = false;
    return () => { if (done) return; done = true; this.inflight.set(a.id, Math.max(0, (this.inflight.get(a.id) || 0) - bytes)); };
  }

  // ---------- sign-up, buckets, keys ----------
  validBucketName(name) {
    if (!BUCKET_RE.test(name || '') || name.includes('..')) throw fail(400, 'Bucket names are 3-63 characters: lowercase letters, numbers, dots and dashes.');
    if (/^trial-/.test(name) || name === 'agents') throw fail(400, 'That bucket name is reserved. Pick another.');
    if (this.catalog.bucket(name)) throw fail(409, 'That bucket name is taken. Pick another.');
  }

  newKey() {
    return { accessKey: 'SPACCT' + randomBytes(7).toString('hex').toUpperCase(), secretKey: randomBytes(30).toString('base64url') };
  }

  freeInUse() {
    let n = 0;
    for (const a of this.catalog.accounts.values()) n += Math.min(this.used(a), this.free(a));
    return n;
  }

  /**
   * Open an account. opts: { bucket, public, trial: { accessKey, bucket } to keep a test key's bucket and files }.
   * Returns { id, accessKey, secretKey, buckets }.
   */
  create(ip, { bucket, public: isPublic = false, trial = null } = {}) {
    const now = Date.now();
    const times = (this.recent.get(ip) || []).filter((t) => now - t < DAY);
    if (times.length >= this.perIp) throw fail(429, 'You already opened accounts today. Use the keys you have, or try again tomorrow.');
    if (this.catalog.accounts.size >= this.max) throw fail(503, 'Sign-ups are full right now. Please try again later.');
    if (this.freeInUse() + this.freeBytes / 20 > this.freeTotalBytes) throw fail(503, 'Free storage is full right now. Please try again later.');
    const buckets = [];
    if (trial) buckets.push(trial.bucket);
    if (bucket) { this.validBucketName(bucket); buckets.push(bucket); }
    if (!buckets.length) throw fail(400, 'Choose a name for your first bucket.');
    const id = 'acct_' + randomBytes(6).toString('hex');
    const k = this.newKey();
    const a = {
      id, created: now, freeBytes: this.freeBytes, balance: '0', carry: 0, billedAt: now, spent: '0',
      keys: { [k.accessKey]: { secretKey: k.secretKey, created: now, label: 'first key' } },
      buckets, topups: [], suspended: null,
    };
    if (bucket) this.catalog.createBucket(bucket, isPublic ? 'public' : 'private');
    if (trial) this.catalog.trials.delete(trial.accessKey); // the bucket now belongs to the account and won't expire
    this.catalog.accounts.set(id, a);
    this.keyIndex.set(k.accessKey, id);
    for (const b of buckets) this.bucketIndex.set(b, id);
    this.catalog.save();
    times.push(now); this.recent.set(ip, times);
    return { id, ...k, buckets };
  }

  addBucket(a, name) {
    if (a.buckets.length >= this.maxBuckets) throw fail(403, `An account can have up to ${this.maxBuckets} buckets.`);
    a.buckets.push(name);
    this.bucketIndex.set(name, a.id);
    this.catalog.save();
  }

  removeBucket(a, name) {
    a.buckets = a.buckets.filter((b) => b !== name);
    this.bucketIndex.delete(name);
    this.catalog.save();
  }

  addKey(a, label = '') {
    if (Object.keys(a.keys).length >= this.maxKeys) throw fail(403, `An account can have up to ${this.maxKeys} keys. Remove one first.`);
    const k = this.newKey();
    a.keys[k.accessKey] = { secretKey: k.secretKey, created: Date.now(), label: String(label).slice(0, 40) };
    this.keyIndex.set(k.accessKey, a.id);
    this.catalog.save();
    return k;
  }

  removeKey(a, ak, using) {
    if (!a.keys[ak]) throw fail(404, 'No such key on this account.');
    if (Object.keys(a.keys).length <= 1) throw fail(400, 'This is your only key. Make a new one before removing it.');
    if (ak === using) throw fail(400, 'You are signed in with this key. Sign in with another key to remove it.');
    delete a.keys[ak];
    this.keyIndex.delete(ak);
    this.catalog.save();
  }

  // ---------- money ----------
  /** Charge every account for what it stored above its free allowance since the last charge. */
  bill(now = Date.now()) {
    let changed = false;
    for (const a of this.catalog.accounts.values()) {
      const elapsed = now - a.billedAt;
      if (elapsed <= 0) continue;
      a.billedAt = now;
      const over = Math.max(0, this.used(a) - this.free(a));
      if (!over) continue;
      // Counted in millionths of a USD₮0 (its smallest unit), with the remainder carried so small charges add up exactly.
      const owed = (over / GB) * Number(this.price) * (elapsed / MONTH) + (a.carry || 0);
      const whole = Math.floor(owed);
      a.carry = owed - whole;
      if (whole > 0) {
        a.balance = (BigInt(a.balance) - BigInt(whole)).toString();
        a.spent = (BigInt(a.spent) + BigInt(whole)).toString();
        changed = true;
      }
    }
    if (changed) this.catalog.save();
    return changed;
  }

  credit(a, atomic, { transaction, payer }) {
    this.bill();
    a.balance = (BigInt(a.balance) + BigInt(atomic)).toString();
    a.topups.push({ t: Date.now(), amount: String(atomic), transaction, payer });
    a.topups = a.topups.slice(-50);
    this.catalog.save();
  }

  // ---------- requests ----------
  /**
   * Throw an S3-style error for requests outside the account's buckets. For uploads, return the facts the upload rule
   * needs ({ keyActive, fitsQuota, sizeOk, ownBucket }); the gateway's rule (and its on-chain circuit) decides.
   */
  check(a, { method, bucket, key, query, headers, makeError }) {
    if (a.suspended) throw makeError('AccountProblem', 'This account is suspended. Contact the gateway owner.', 403);
    if (!bucket) return null; // ListBuckets is filtered to the account's own buckets
    const own = a.buckets.includes(bucket);
    if (!key && method === 'PUT') {
      if (own) throw makeError('BucketAlreadyOwnedByYou', 'Your previous request to create the named bucket succeeded and you already own it.', 409);
      try { this.validBucketName(bucket); } catch (e) {
        throw makeError(e.status === 409 ? 'BucketAlreadyExists' : 'InvalidBucketName', e.message, e.status);
      }
      if (a.buckets.length >= this.maxBuckets) throw makeError('TooManyBuckets', `An account can have up to ${this.maxBuckets} buckets.`, 400);
      return null;
    }
    if (!own) throw makeError('AccessDenied', 'Your keys can only use your own buckets.', 403);
    const src = headers['x-amz-copy-source'];
    if (src) {
      const b = decodeURIComponent(String(src).replace(/^\//, '').split('/')[0]);
      if (!a.buckets.includes(b)) throw makeError('AccessDenied', 'You can only copy from your own buckets.', 403);
    }
    if (method === 'PUT' && key) {
      let incoming = Number(headers['x-amz-decoded-content-length'] ?? headers['content-length']);
      if (src) {
        const parts = decodeURIComponent(String(src).replace(/^\//, '').split('?')[0]).split('/');
        incoming = this.catalog.bucket(parts[0])?.objects.get(parts.slice(1).join('/'))?.size ?? 0;
      }
      const limit = this.limit(a);
      const sizeOk = Number.isFinite(incoming) && incoming >= 0 && incoming <= 5 * GB;
      const replaced = query.has('uploadId')
        ? this.catalog.uploads?.get(query.get('uploadId'))?.parts.get(Number(query.get('partNumber')))?.size || 0
        : this.catalog.bucket(bucket)?.objects.get(key)?.size || 0;
      const total = this.used(a) + (this.inflight.get(a.id) || 0) - replaced + (Number.isFinite(incoming) ? incoming : 0);
      return {
        account: true, lengthKnown: Number.isFinite(incoming), incoming, keyActive: true, sizeOk,
        fitsQuota: sizeOk && total <= limit, ownBucket: true, quota: limit, balance: a.balance, freeBytes: this.free(a),
      };
    }
    return null;
  }

  /** What the console's account page shows. Secrets are never sent back. */
  view(a, usingKey) {
    this.bill();
    const used = this.used(a);
    const over = Math.max(0, used - this.free(a));
    const monthly = Math.ceil((over / GB) * Number(this.price));
    return {
      id: a.id, created: a.created, used, freeBytes: this.free(a), limit: this.limit(a),
      balance: fromAtomic(a.balance), spent: fromAtomic(a.spent), monthly: fromAtomic(monthly),
      pricePerGBMonth: fromAtomic(this.price), suspended: a.suspended,
      canUpload: used < this.limit(a),
      buckets: a.buckets.map((name) => { const b = this.catalog.bucket(name); return { name, policy: b?.policy || 'private', objects: b?.objects.size || 0, bytes: this.catalog.bucketBytes(name) }; }),
      keys: Object.entries(a.keys).map(([ak, k]) => ({ accessKey: ak, created: k.created, label: k.label, current: ak === usingKey })),
      topups: a.topups.slice(-10).map((t) => ({ ...t, amount: fromAtomic(t.amount) })),
    };
  }
}
