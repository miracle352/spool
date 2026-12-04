// spool devnode: a local stand-in for a TapeRelay communication node.
//
// TapeRelay has no testnet: its nodes only serve X Layer mainnet circuits, so every upload in development costs a
// funded circuit. The devnode speaks the same HTTP API the official client libraries use (objects, claims, list,
// release, recycle bin, usage, signed pointers), so @taperelay/client and @tapestore/client work against it unchanged.
//
// It is for development only: it checks request shape and object hashes but does NOT verify signatures against
// the chain or enforce quotas. Never expose it publicly.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_OBJECT = 1 << 20;
const HEX64 = /^[0-9a-f]{64}$/;
const sha = (b) => createHash('sha256').update(b).digest('hex');

export class DevNode {
  constructor(dir, { name = 'dev.spool.local:4246', freeBytes = 5 * 1024 ** 3 } = {}) {
    this.dir = dir;
    this.name = name;
    this.freeBytes = freeBytes;
    this.claims = new Map();    // account -> Map(sha -> claimedAt)
    this.released = new Map();  // account -> Map(sha -> { releasedAt, sessionKey })
    this.pointers = new Map();  // `${account}/${name}` -> body text
    this.sizes = new Map();     // sha -> size
    this.stats = { uploads: 0, claims: 0, reads: 0, releases: 0 };
  }

  path(h) { return join(this.dir, 'objects', h.slice(0, 2), h); }

  async init() {
    await mkdir(join(this.dir, 'objects'), { recursive: true });
    try {
      const s = JSON.parse(await readFile(join(this.dir, 'state.json'), 'utf8'));
      for (const [a, m] of Object.entries(s.claims || {})) this.claims.set(a, new Map(Object.entries(m)));
      for (const [a, m] of Object.entries(s.released || {})) this.released.set(a, new Map(Object.entries(m)));
      for (const [k, v] of Object.entries(s.pointers || {})) this.pointers.set(k, v);
      for (const [k, v] of Object.entries(s.sizes || {})) this.sizes.set(k, v);
    } catch { /* fresh node */ }
    return this;
  }

  // One save at a time: overlapping saves shared one .tmp file and the second rename failed.
  persist() {
    this.saving = (this.saving || Promise.resolve()).then(() => this.save(), () => this.save());
    return this.saving;
  }

  async save() {
    const s = {
      claims: Object.fromEntries([...this.claims].map(([a, m]) => [a, Object.fromEntries(m)])),
      released: Object.fromEntries([...this.released].map(([a, m]) => [a, Object.fromEntries(m)])),
      pointers: Object.fromEntries(this.pointers), sizes: Object.fromEntries(this.sizes),
    };
    const f = join(this.dir, 'state.json');
    await writeFile(f + '.tmp', JSON.stringify(s));
    await rename(f + '.tmp', f);
  }

  async has(h) { try { await stat(this.path(h)); return true; } catch { return false; } }

  claimsOf(a) { if (!this.claims.has(a)) this.claims.set(a, new Map()); return this.claims.get(a); }

  usageOf(a) {
    let bytes = 0;
    const c = this.claims.get(a);
    if (c) for (const h of c.keys()) bytes += this.sizes.get(h) || 0;
    const r = this.released.get(a);
    if (r) for (const h of r.keys()) bytes += this.sizes.get(h) || 0; // recycle bin still counts (TapeStore §4.5)
    return { bytes, objects: c?.size || 0 };
  }

  listen(port, host = '127.0.0.1') {
    this.server = createServer((req, res) => this.handle(req, res).catch((e) => {
      if (!res.headersSent) this.json(res, 500, { error: 'internal' });
      console.error('devnode', e);
    }));
    return new Promise((r) => this.server.listen(port, host, () => r(this.server.address())));
  }

  close() { return new Promise((r) => this.server?.close(r)); }

  json(res, status, obj) {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length });
    res.end(b);
  }

  async body(req, limit = MAX_OBJECT + 1) {
    const parts = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > limit) return null; parts.push(c); }
    return Buffer.concat(parts);
  }

  account(req) {
    const a = req.headers['tr-account'];
    return typeof a === 'string' && a.length <= 80 ? a : null;
  }

  async handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const m = req.method;
    let r;

    if (m === 'GET' && p === '/v1/info') {
      return this.json(res, 200, {
        protocol: 'taperelay', node: this.name, software: 'spool-devnode', dev: true,
        free: { bytes: this.freeBytes }, retention: { objectsDays: 30, note: 'devnode keeps everything until released' },
        features: ['recycle-bin', 'pointers'], mirrors: [],
      });
    }

    if ((r = /^\/v1\/objects\/([0-9a-f]{64})$/.exec(p)) && (m === 'GET' || m === 'HEAD')) {
      const h = r[1];
      if (!(await this.has(h))) return this.json(res, 404, { error: 'not-found' });
      const bytes = await readFile(this.path(h));
      this.stats.reads++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
      return res.end(m === 'HEAD' ? undefined : bytes);
    }

    if (m === 'POST' && p === '/v1/objects') {
      const a = this.account(req);
      if (!a) return this.json(res, 401, { error: 'unauthorized' });
      const bytes = await this.body(req);
      if (!bytes) return this.json(res, 413, { error: 'too-large' });
      const h = sha(bytes);
      if (req.headers['tr-object'] && req.headers['tr-object'] !== h) return this.json(res, 400, { error: 'object-mismatch' });
      const created = !(await this.has(h));
      if (created) {
        await mkdir(join(this.dir, 'objects', h.slice(0, 2)), { recursive: true });
        const tmp = this.path(h) + '.' + randomBytes(4).toString('hex');
        await writeFile(tmp, bytes);
        await rename(tmp, this.path(h));
      }
      this.sizes.set(h, bytes.length);
      this.claimsOf(a).set(h, Date.now());
      this.released.get(a)?.delete(h);
      this.stats.uploads++;
      await this.persist();
      return this.json(res, created ? 201 : 200, { sha256: h });
    }

    if (m === 'POST' && p === '/v1/objects/claim') {
      const a = this.account(req);
      if (!a) return this.json(res, 401, { error: 'unauthorized' });
      const { objects } = JSON.parse((await this.body(req, 1 << 20)).toString('utf8'));
      if (!Array.isArray(objects) || objects.length > 1000 || !objects.every((h) => HEX64.test(h))) return this.json(res, 400, { error: 'bad-request' });
      const claimed = [], missing = [];
      for (const h of objects) {
        if (await this.has(h)) { this.claimsOf(a).set(h, Date.now()); this.released.get(a)?.delete(h); claimed.push(h); } else missing.push(h);
      }
      this.stats.claims += claimed.length;
      await this.persist();
      return this.json(res, 200, { claimed, missing });
    }

    if (m === 'GET' && p === '/v1/objects') {
      const a = u.searchParams.get('account') || this.account(req);
      const limit = Math.min(1000, Number(u.searchParams.get('limit') || 1000));
      const all = [...(this.claims.get(a)?.keys() || [])].sort();
      const cursor = u.searchParams.get('cursor');
      const after = cursor ? Buffer.from(cursor, 'base64url').toString() : '';
      const page = all.filter((h) => h > after).slice(0, limit);
      const out = { items: page.map((h) => ({ sha256: h, size: this.sizes.get(h) || 0, claimedAt: this.claims.get(a).get(h) })) };
      if (page.length === limit && all.some((h) => h > page[page.length - 1])) out.next = Buffer.from(page[page.length - 1]).toString('base64url');
      return this.json(res, 200, out);
    }

    if (m === 'POST' && p === '/v1/objects/release') {
      const a = this.account(req);
      if (!a) return this.json(res, 401, { error: 'unauthorized' });
      const { objects } = JSON.parse((await this.body(req, 1 << 20)).toString('utf8'));
      if (!Array.isArray(objects) || objects.length > 1000) return this.json(res, 400, { error: 'bad-request' });
      const c = this.claimsOf(a);
      if (!this.released.has(a)) this.released.set(a, new Map());
      for (const h of objects) {
        if (c.delete(h)) this.released.get(a).set(h, { releasedAt: Date.now(), sessionKey: '0x0000000000000000000000000000000000000000' });
      }
      this.stats.releases += objects.length;
      await this.persist();
      res.writeHead(204); return res.end();
    }

    if (m === 'GET' && p === '/v1/objects/released') {
      const a = u.searchParams.get('account') || this.account(req);
      const items = [...(this.released.get(a) || new Map())].map(([h, v]) => ({ sha256: h, ...v }));
      return this.json(res, 200, { items });
    }

    if (m === 'GET' && (r = /^\/v1\/usage\/(.+)$/.exec(p))) {
      const a = decodeURIComponent(r[1]);
      const { bytes, objects } = this.usageOf(a);
      return this.json(res, 200, { account: a, used: bytes, objects, free: this.freeBytes, quota: this.freeBytes, packages: [] });
    }

    if ((r = /^\/v1\/pointers\/([^/]+)\/([a-z0-9-]{1,21})$/.exec(p))) {
      const key = `${decodeURIComponent(r[1])}/${r[2]}`;
      if (m === 'PUT') {
        const text = (await this.body(req, 16384)).toString('utf8');
        let v; try { v = JSON.parse(text).pointer.version; } catch { return this.json(res, 400, { error: 'bad-pointer' }); }
        const old = this.pointers.get(key);
        if (old && JSON.parse(old).pointer.version >= v) return this.json(res, 409, { error: 'pointer-not-newer' });
        this.pointers.set(key, text);
        await this.persist();
        res.writeHead(204); return res.end();
      }
      if (m === 'GET') {
        const t = this.pointers.get(key);
        if (!t) return this.json(res, 404, { error: 'not-found' });
        res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(t);
      }
    }

    return this.json(res, 404, { error: 'not-found' });
  }
}
