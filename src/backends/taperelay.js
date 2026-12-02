// TapeRelay backend: stores Spool objects as TapeRelay public files (1 MiB chunks + index objects + manifest),
// replicated to every server listed in the circuit's developer key. Uses the official client libraries.
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  planPublicFile, uploadToServers, readObject, readFile, parseManifest, developerKeyAuth, describeDeveloperKey,
  serversOfKey, createDeveloperKey, keyWallet, makePointer, signPointer, publishPointer,
  planEncryptedFile, generateKeyPair, shareLink,
} from '@taperelay/client';
import { createStoreClient, checkReplicas, repairReplicas } from '@tapestore/client';

const RELEASE_BATCH = 1000;
export const PLAYER_BASE = 'https://www.taperelay.com'; // TapeRelay's official player opens /f/<circuit>/<envelope>#k=<file key>
export const SHARE_MAX = 1 << 30;
const READ_WINDOW = 8 << 20;
const MAX_MANIFEST = 16384;

export class TapeRelayBackend {
  /**
   * opts: { developerKey, dataDir, fetch?, network? }
   */
  constructor({ developerKey, dataDir, fetch, network = 'X Layer mainnet (chain 196)' }) {
    const k = describeDeveloperKey(developerKey);
    this.kind = 'taperelay';
    this.account = k.account;
    this.servers = serversOfKey(developerKey);
    this.scopes = k.scopes;
    this.expires = k.expires;
    this.auth = developerKeyAuth(developerKey);
    this.client = createStoreClient({ ...(fetch ? { fetch } : {}), mirrors: 'auto' });
    this.tmpDir = join(dataDir, 'tmp');
    this.network = network;
    this.manifests = new Map(); // ref -> parsed manifest (small LRU-ish cache)
    this.pendingReplicas = 0;
  }

  static async fromEnv(dataDir) {
    if (process.env.TAPERELAY_KEY) return new TapeRelayBackend({ developerKey: process.env.TAPERELAY_KEY.trim(), dataDir }).init();
    throw new Error('TAPERELAY_KEY is not set. Create a developer key in the TapeRelay console (https://www.taperelay.com/console/) '
      + 'with the "objects" and "release" scopes, or run `spool dev` to use a local devnode.');
  }

  /** A backend wired to a local devnode, with a throwaway holder wallet and developer key. */
  /** nodes: [{ name: 'dev1.spool.local:4246', port }] — local devnodes standing in for independent operators. */
  static async forDevNode({ dataDir, nodes, port, account = '1.2.9999' }) {
    nodes ??= [{ name: 'dev1.spool.local:4246', port }];
    const map = new Map(nodes.map((n) => [`https://${n.name}`, `http://127.0.0.1:${n.port}`]));
    const fetchImpl = (url, opts) => {
      let u = String(url);
      for (const [from, to] of map) if (u.startsWith(from)) { u = to + u.slice(from.length); break; }
      return globalThis.fetch(u, opts);
    };
    const holder = keyWallet(randomBytes(32));
    const { key } = await createDeveloperKey({
      wallet: holder, account, servers: nodes.map((n) => n.name), now: Math.floor(Date.now() / 1000), days: 366,
      scopes: ['objects', 'release', 'pointers'], note: 'spool devnode',
    });
    return new TapeRelayBackend({ developerKey: key, dataDir, fetch: fetchImpl, network: `local devnodes (${nodes.length})` }).init();
  }

  async init() {
    await mkdir(this.tmpDir, { recursive: true });
    return this;
  }

  /** source: AsyncIterable<Buffer>. Spools to a temp file, then uploads as a TapeRelay public file. */
  async put(source, { name = '', contentType = 'application/octet-stream' } = {}) {
    const tmp = join(this.tmpDir, randomBytes(12).toString('hex'));
    await pipeline(Readable.from(source), createWriteStream(tmp));
    const { size } = await stat(tmp);
    if (size === 0) { await rm(tmp, { force: true }); return { ref: null, objects: [], size: 0 }; } // TapeRelay files are >= 1 byte
    try {
      const blob = await openAsBlob(tmp, { type: contentType });
      const plan = await planPublicFile(blob, { name: name.slice(0, 200), contentType, withManifest: true });
      const r = await uploadToServers(this.client, this.servers, this.auth, blob, { plan });
      if (!r.stored) throw Object.assign(new Error(`TapeRelay did not store the file: ${r.message}`), { code: 'not-stored' });
      const ref = plan.manifestObject.sha256;
      this.manifests.set(ref, plan.manifest);
      const objects = [...new Set([ref, ...plan.indexObjects.map((o) => o.sha256), ...plan.chunkHashes])];
      // Remaining servers keep uploading in the background; keep the temp file until they settle.
      this.pendingReplicas++;
      r.settled.then((s) => { if (s.failed?.length) console.warn('replica upload failed on', s.failed.map((f) => f.server).join(', ')); })
        .catch(() => {}).finally(() => { this.pendingReplicas--; rm(tmp, { force: true }); });
      return { ref, objects, size, stored: r.ok, pending: r.pending.map((p) => p.server) };
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /**
   * Store a copy of a file in TapeRelay's own encrypted-file format and return a share link that opens in TapeRelay's
   * player. The file key only ever lives in the link's #fragment, so browsers never send it to any server.
   * source: AsyncIterable of plaintext bytes.
   */
  async putShare(source, { name = '', contentType = 'application/octet-stream' } = {}) {
    const tmp = join(this.tmpDir, randomBytes(12).toString('hex'));
    await pipeline(Readable.from(source), createWriteStream(tmp));
    const { size } = await stat(tmp);
    if (size === 0) { await rm(tmp, { force: true }); throw Object.assign(new Error('TapeRelay cannot share an empty file.'), { code: 'empty' }); }
    if (size > SHARE_MAX) { await rm(tmp, { force: true }); throw Object.assign(new Error('Share links are limited to 1 GiB per file.'), { code: 'too-large' }); }
    let plan;
    try {
      const blob = await openAsBlob(tmp, { type: contentType });
      // TapeRelay wraps the file key for its maker; a throwaway key pair fills that slot. Recipients use the link's key.
      plan = await planEncryptedFile(blob, { name: name.slice(0, 200), contentType, from: this.account, selfKey: generateKeyPair().publicKey });
      const r = await uploadToServers(this.client, this.servers, this.auth, blob, { plan });
      if (!r.stored) throw Object.assign(new Error(`TapeRelay did not store the shared copy: ${r.message}`), { code: 'not-stored' });
      const url = shareLink({ base: PLAYER_BASE, circuit: this.account, envelope: plan.envelope.sha256, fileKey: plan.fileKey, servers: this.servers.slice(0, 3) });
      const objects = [...new Set([plan.envelope.sha256, ...plan.indexObjects.map((o) => o.sha256), ...plan.chunkHashes])];
      this.pendingReplicas++;
      r.settled.catch(() => {}).finally(() => { this.pendingReplicas--; rm(tmp, { force: true }); });
      return { url, envelope: plan.envelope.sha256, objects };
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    } finally {
      plan?.dispose();
    }
  }

  async manifest(ref) {
    if (this.manifests.has(ref)) return this.manifests.get(ref);
    const bytes = await readObject(this.client, this.servers, ref, { maxBytes: MAX_MANIFEST });
    const m = parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (this.manifests.size > 5000) this.manifests.clear();
    this.manifests.set(ref, m);
    return m;
  }

  /** Yields bytes [start, end) of the file, verified chunk by chunk by the client library. */
  async *read(ref, { start = 0, end } = {}) {
    if (!ref) return;
    const m = await this.manifest(ref);
    const stop = Math.min(end ?? m.size, m.size);
    for (let s = start; s < stop; s += READ_WINDOW) {
      const e = Math.min(stop, s + READ_WINDOW);
      yield Buffer.from(await readFile(this.client, this.servers, m, { start: s, end: e }));
    }
  }

  async release(hashes) {
    if (!hashes.length) return { released: 0 };
    if (!this.scopes.includes('release')) {
      console.warn(`developer key has no "release" scope: ${hashes.length} objects stay claimed until released from the console`);
      return { released: 0, skipped: hashes.length };
    }
    const failed = [];
    for (const s of this.servers) {
      try {
        for (let i = 0; i < hashes.length; i += RELEASE_BATCH) await this.client.release(s, this.auth, hashes.slice(i, i + RELEASE_BATCH));
      } catch (e) { failed.push({ server: s, code: e.code || 'error' }); }
    }
    return { released: hashes.length, failed };
  }

  async health(ref, objects) {
    const report = await checkReplicas(this.client, this.servers, this.auth, objects);
    const servers = Object.fromEntries(this.servers.map((s) => [s, report[s].missing === null
      ? { ok: false, code: report[s].code } : { ok: report[s].missing.length === 0, missing: report[s].missing.length }]));
    return { servers, objects: new Set(objects).size, report };
  }

  async repair(objects) {
    const report = await checkReplicas(this.client, this.servers, this.auth, objects);
    return repairReplicas(this.client, report, this.auth);
  }

  async usage() {
    const out = {};
    await Promise.all(this.servers.map(async (s) => {
      try { out[s] = await this.client.usage(s, this.auth); } catch (e) { out[s] = { error: e.code || 'error' }; }
    }));
    return out;
  }

  /** Newest signed pointer for `name` across our servers: { version, target } or null. */
  async pointerState(name) {
    let best = null;
    await Promise.all(this.servers.map(async (s) => {
      try {
        const item = await this.client.getPointer(s, this.account, name);
        const p = item?.pointer;
        if (p && Number.isSafeInteger(p.version) && /^0x[0-9a-f]{64}$/.test(p.target) && (!best || p.version > best.version)) best = { version: p.version, target: p.target.slice(2) };
      } catch { /* not-found or unreachable */ }
    }));
    return best;
  }

  async readPointer(name) { return (await this.pointerState(name))?.target ?? null; }

  async publishPointer(name, target) {
    if (!this.scopes.includes('pointers')) return { skipped: 'developer key has no "pointers" scope' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = Math.max(this.pointerVersions?.[name] ?? 0, attempt ? (await this.pointerState(name))?.version ?? 0 : 0);
      const pointer = makePointer({ account: this.account, name, target, kind: 'manifest', previous, now: Math.floor(Date.now() / 1000) });
      const signed = await signPointer(this.auth, pointer);
      const r = await publishPointer(this.client, this.servers, this.auth, signed);
      if (r.stored.length) {
        this.pointerVersions = { ...this.pointerVersions, [name]: pointer.version };
        return { version: pointer.version, stored: r.stored, failed: r.failed };
      }
      if (!r.newer.length) return { version: null, stored: [], failed: r.failed };
    }
    return { version: null, stored: [], failed: [{ code: 'pointer-not-newer' }] };
  }

  describe() {
    return { kind: 'taperelay', network: this.network, account: this.account, servers: this.servers, scopes: this.scopes, keyExpires: new Date(this.expires * 1000).toISOString() };
  }
}
