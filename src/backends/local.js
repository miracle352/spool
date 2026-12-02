// Local content-addressed store that mirrors TapeRelay's storage model: files are split into 1 MiB chunks named by
// SHA-256, a manifest object lists the chunks, and the manifest's own hash is the file's address. Identical chunks are
// stored once. Reads verify every chunk. This lets Spool run (and be tested) with no network and no tokens.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, stat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const CHUNK = 1 << 20;
const sha = (b) => createHash('sha256').update(b).digest('hex');

export class LocalBackend {
  constructor(dir) {
    this.dir = dir;
    this.kind = 'local';
  }

  async init() { await mkdir(join(this.dir, 'objects'), { recursive: true }); return this; }

  path(h) { return join(this.dir, 'objects', h.slice(0, 2), h); }

  async has(h) { try { await stat(this.path(h)); return true; } catch { return false; } }

  async writeObject(bytes) {
    const h = sha(bytes);
    const p = this.path(h);
    if (!(await this.has(h))) {
      await mkdir(join(this.dir, 'objects', h.slice(0, 2)), { recursive: true });
      const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, p);
    }
    return h;
  }

  async readObject(h) {
    const bytes = await readFile(this.path(h));
    if (sha(bytes) !== h) throw Object.assign(new Error(`object ${h} failed verification`), { code: 'corrupt' });
    return bytes;
  }

  /** source: AsyncIterable<Buffer>. Returns { ref, objects, size }. */
  async put(source, { name = '', contentType = 'application/octet-stream' } = {}) {
    const chunks = [];
    let size = 0;
    let pending = [];
    let pendingLen = 0;
    const flush = async (final) => {
      while (pendingLen >= CHUNK || (final && pendingLen > 0)) {
        const all = pending.length === 1 ? pending[0] : Buffer.concat(pending);
        const piece = all.subarray(0, Math.min(CHUNK, all.length));
        const rest = all.subarray(piece.length);
        chunks.push(await this.writeObject(Buffer.from(piece)));
        pending = rest.length ? [rest] : [];
        pendingLen = rest.length;
      }
    };
    for await (const buf of source) {
      size += buf.length;
      pending.push(buf);
      pendingLen += buf.length;
      if (pendingLen >= CHUNK) await flush(false);
    }
    await flush(true);
    const manifest = Buffer.from(JSON.stringify({ v: 1, name, contentType, size, chunkSize: CHUNK, chunks }));
    const ref = await this.writeObject(manifest);
    return { ref, objects: [ref, ...chunks], size };
  }

  async manifest(ref) { return JSON.parse((await this.readObject(ref)).toString('utf8')); }

  /** Yields bytes [start, end) of the file. */
  async *read(ref, { start = 0, end } = {}) {
    const m = await this.manifest(ref);
    const stop = Math.min(end ?? m.size, m.size);
    if (start >= stop) return;
    const first = Math.floor(start / m.chunkSize);
    const last = Math.floor((stop - 1) / m.chunkSize);
    for (let i = first; i <= last; i++) {
      const bytes = await this.readObject(m.chunks[i]);
      const base = i * m.chunkSize;
      yield bytes.subarray(Math.max(0, start - base), Math.min(bytes.length, stop - base));
    }
  }

  async objectsOf(ref) { const m = await this.manifest(ref); return [ref, ...m.chunks]; }

  async release(hashes) {
    for (const h of hashes) await rm(this.path(h), { force: true });
    return { released: hashes.length };
  }

  async health(ref, objects) {
    const objs = objects ?? (ref ? await this.objectsOf(ref) : []);
    let missing = 0;
    for (const h of new Set(objs)) if (!(await this.has(h))) missing++;
    return { servers: { local: { ok: missing === 0, missing } }, objects: new Set(objs).size };
  }

  async repair() { return { local: { repaired: 0, claimed: 0, failed: 0 } }; }

  async usage() {
    let bytes = 0, objects = 0;
    const root = join(this.dir, 'objects');
    for (const d of await readdir(root).catch(() => [])) {
      for (const f of await readdir(join(root, d)).catch(() => [])) {
        if (f.endsWith('.tmp')) continue;
        objects++;
        bytes += (await stat(join(root, d, f))).size;
      }
    }
    return { local: { objects, bytes } };
  }

  async publishPointer(name, target) {
    await mkdir(join(this.dir, 'pointers'), { recursive: true });
    await writeFile(join(this.dir, 'pointers', name), target);
    return { version: Date.now(), stored: ['local'] };
  }

  async readPointer(name) {
    try { return (await readFile(join(this.dir, 'pointers', name), 'utf8')).trim(); } catch { return null; }
  }

  describe() { return { kind: 'local', dir: this.dir, network: 'none (local dev store)' }; }
}
