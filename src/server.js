// Spool: an S3-compatible gateway in front of TapeRelay (or a local store with the same model).
import { Policy } from './policy.js';
import { DecisionLog } from './decisions.js';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, writeFile, rm, open } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { verifyRequest, AuthError } from './sigv4.js';
import { decodeBody, checkDigests, readSmallBody, BodyError } from './body.js';
import { doc, el, blocks, text, isoDate, httpDate } from './xml.js';
import { seal, unseal, cipherRange } from './sealed.js';
import { toAtomic, fromAtomic } from './accounts.js';

const BUCKET_RE = /^(?!\d+\.\d+\.\d+\.\d+$)(?!xn--)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PASSTHROUGH_HEADERS = ['cache-control', 'content-disposition', 'content-encoding', 'content-language', 'expires'];
const KEEPALIVE_MS = 10_000;
// Room kept free on every TapeRelay server: uploads from test keys, accounts and agents stop before a server is full,
// so the owner's own writes (catalog backups, repairs) always fit.
const CAPACITY_MARGIN = 256 * 1024 * 1024;

export class S3Error extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); this.code = code; this.status = status; this.extra = extra; }
}

const notFoundBucket = (b) => new S3Error('NoSuchBucket', 'The specified bucket does not exist', 404, { BucketName: b });
const notFoundKey = (k) => new S3Error('NoSuchKey', 'The specified key does not exist.', 404, { Key: k });

function metaFrom(headers) {
  const meta = {};
  for (const [k, v] of Object.entries(headers)) if (k.startsWith('x-amz-meta-')) meta[k] = Array.isArray(v) ? v.join(',') : v;
  const extra = {};
  for (const h of PASSTHROUGH_HEADERS) if (headers[h] !== undefined && !(h === 'content-encoding' && /aws-chunked/.test(headers[h]))) extra[h] = headers[h];
  if (extra['content-encoding']) extra['content-encoding'] = extra['content-encoding'].split(',').map((s) => s.trim()).filter((s) => s && s !== 'aws-chunked').join(',');
  if (!extra['content-encoding']) delete extra['content-encoding'];
  return { meta, extra };
}

function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multiple or malformed ranges: S3 serves the whole object
  let start, end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') { const n = Number(m[2]); if (n === 0) return 'invalid'; start = Math.max(0, size - n); end = size; }
  else { start = Number(m[1]); end = m[2] === '' ? size : Math.min(size, Number(m[2]) + 1); }
  if (start >= size || start >= end) return 'invalid';
  return { start, end };
}

export class Spool {
  /**
   * opts: { backend, catalog, credentials: Map(accessKey -> secret), masterKey: Buffer, dataDir, region, baseDomain, log }
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.policy ??= new Policy();
    this.decisions ??= this.catalog ? new DecisionLog(this.catalog) : null;
    this.uploadsPaused ??= /^(1|true|yes|on)$/i.test(process.env.SPOOL_PAUSE_UPLOADS || '');
    this.region ??= 'us-east-1';
    this.log ??= () => {};
    this.inflight = 0;
    this.gcQueue = new Set();
    this.events = this.catalog?.events ?? []; // recent activity for the console (saved with the catalog)
    this.started = Date.now();
    try { this.publicUrl = process.env.SPOOL_PUBLIC_URL ? new URL(process.env.SPOOL_PUBLIC_URL) : null; } catch { this.publicUrl = null; }
  }

  // ---------- garbage collection (safe releases) ----------
  scheduleRelease(hashes) {
    for (const h of hashes) this.gcQueue.add(h);
    this.runGc();
  }

  // Writers and the garbage collector never overlap: a write that dedups against a chunk must not race its release.
  async beginWrite() {
    while (this.gcPromise) await this.gcPromise;
    this.inflight++;
  }

  endWrite() {
    this.inflight--;
    this.runGc();
    // Check copies a little after a burst of writes, once background replica uploads have had time to settle.
    if (this.keeper) {
      clearTimeout(this.sweepSoon);
      this.sweepSoon = setTimeout(() => this.keeper.sweep().catch(() => {}), 45_000);
      this.sweepSoon.unref?.();
    }
  }

  runGc() {
    if (this.gcPromise || this.inflight > 0 || !this.gcQueue.size) return this.gcPromise;
    this.gcPromise = this.gcOnce().finally(() => { this.gcPromise = null; if (this.gcQueue.size) this.runGc(); });
    return this.gcPromise;
  }

  async gcOnce() {
    try {
      const batch = [...this.gcQueue].filter((h) => !this.catalog.isReferenced(h));
      this.gcQueue.clear();
      if (batch.length) {
        await this.backend.release(batch);
        this.note('release', { objects: batch.length });
      }
    } catch (e) {
      this.log('gc error', e);
    }
  }

  note(type, data) {
    this.events.push({ t: Date.now(), type, ...data });
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
  }

  // ---------- storage helpers ----------
  isSealed(bucket) { return this.catalog.bucket(bucket)?.policy !== 'public'; }

  /** Must be called between beginWrite() and endWrite(). */
  async store(bucket, key, source, contentType) {
    if (this.isSealed(bucket)) {
      const { stream, meta } = seal(this.masterKey, source);
      const r = await this.backend.put(stream, { name: '', contentType: 'application/octet-stream' });
      return { ...r, sealed: meta };
    }
    const r = await this.backend.put(source, { name: key.split('/').pop(), contentType });
    return { ...r, sealed: null };
  }

  /** Yields plaintext bytes [start, end) of an entry. */
  async *readEntry(entry, start, end) {
    if (entry.size === 0 || start >= end) return;
    if (entry.sealed) {
      const { cStart, cEnd } = cipherRange(entry.size, start, end);
      yield* unseal(this.masterKey, entry.sealed, entry.size, this.backend.read(entry.ref, { start: cStart, end: cEnd }), start, end);
    } else {
      yield* this.backend.read(entry.ref, { start, end });
    }
  }

  // ---------- HTTP ----------
  listen(port, host = '0.0.0.0') {
    this.server = createServer((req, res) => this.handle(req, res));
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    return new Promise((resolve) => this.server.listen(port, host, () => resolve(this.server.address())));
  }

  close() { return new Promise((r) => this.server?.close(r)); }

  async handle(req, res) {
    const requestId = randomBytes(8).toString('hex').toUpperCase();
    res.setHeader('x-amz-request-id', requestId);
    res.setHeader('x-amz-id-2', requestId);
    res.setHeader('Server', 'Spool');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'ETag, x-amz-request-id, x-amz-version-id, Content-Range, x-amz-checksum-crc32, x-spool-decision, x-spool-receipt, x-spool-rule-input');
    // "/" is both the landing page (browsers) and ListBuckets (signed S3 calls). Without these, a browser can reuse a
    // signed ListBuckets reply when someone later opens the site, and show XML instead of the page.
    res.setHeader('Vary', 'Accept, Authorization');
    res.setHeader('Cache-Control', 'no-store');
    const t0 = Date.now();
    const url = req.url || '/';
    const qi = url.indexOf('?');
    const rawPath = qi < 0 ? url : url.slice(0, qi);
    const rawQuery = qi < 0 ? '' : url.slice(qi + 1);
    let bucket = '', key = '', release = null;
    try {
      if (req.method === 'OPTIONS') return this.preflight(req, res);
      if (this.redirectToPublicHost(req, res, rawPath, rawQuery)) return;
      if (req.method === 'GET' && (rawPath === '/console' || rawPath === '/console/')) return await this.consolePage(res);
      const signed = !!req.headers.authorization || /(^|&)(X-Amz-Signature|Signature)=/.test(rawQuery);
      if (req.method === 'GET' && !signed && (rawPath === '/verify' || rawPath === '/verify/')) return await this.staticPage(res, 'verify.html');
      if (req.method === 'GET' && !signed && (rawPath === '/docs' || rawPath === '/docs/')) return await this.staticPage(res, 'docs.html');
      if (req.method === 'GET' && rawPath === '/' && !req.headers.authorization && !rawQuery && /text\/html/.test(req.headers.accept || '')) {
        return await this.staticPage(res, 'landing.html');
      }
      if (req.method === 'GET' && rawPath === '/_spool/public') return this.publicStatus(res);
      if (req.method === 'GET' && rawPath === '/_spool/verify') return await this.verifyOnChain(res, rawQuery);
      if (req.method === 'GET' && rawPath === '/_spool/policy') return this.sendJson(res, 200, this.policyStatus());
      if (req.method === 'GET' && rawPath === '/_spool/decisions') return this.sendJson(res, 200, this.decisionsView(new URLSearchParams(rawQuery)));
      if (req.method === 'GET' && rawPath === '/favicon.ico') {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#172031"><circle cx="12" cy="12" r="10.5" stroke-width="1.8"/><circle cx="12" cy="12" r="3" stroke-width="1.8"/><circle cx="12" cy="5.5" r="1.6" stroke-width="1.4"/><circle cx="17.6" cy="15.2" r="1.6" stroke-width="1.4"/><circle cx="6.4" cy="15.2" r="1.6" stroke-width="1.4"/></svg>';
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400' }); return res.end(svg);
      }
      if (rawPath === '/_spool/trial' && req.method === 'POST') return this.createTrial(req, res);
      if (rawPath === '/_spool/signup' && req.method === 'POST') return await this.signup(req, res);
      if (rawPath === '/_spool/report' && req.method === 'POST') return await this.report(req, res);
      if (req.method === 'GET' && !signed && (rawPath === '/terms' || rawPath === '/terms/')) return await this.staticPage(res, 'terms.html');
      if (rawPath.startsWith('/_spool/')) return await this.api(req, res, rawPath, rawQuery);
      let vhost;
      ({ bucket, key, vhost } = this.route(req, rawPath));
      if (this.x402 && req.method === 'PUT' && key && bucket === this.x402.bucket && !req.headers.authorization
        && !/(^|&)(X-Amz-Algorithm|AWSAccessKeyId)=/.test(rawQuery)) {
        return await this.x402Put(req, res, { bucket, key, rawPath });
      }
      const bucketPrefix = vhost ? '/' + bucket : '';
      const auth = verifyRequest({ method: req.method, rawPath, rawQuery, headers: req.headers, bucketPrefix },
        (ak) => this.lookupSecret(ak));
      const query = new URLSearchParams(rawQuery);
      const trial = this.trials?.get(auth.accessKey) || null;
      const account = trial ? null : this.accounts?.byKey(auth.accessKey) || null;
      if (bucket && this.readOnlyKeys?.has(auth.accessKey) && this.isScopedBucket(bucket)) {
        throw new S3Error('NoSuchBucket', 'The specified bucket does not exist', 404);
      }
      let facts = null;
      const makeError = (c, m, st) => new S3Error(c, m, st);
      if (trial) {
        facts = this.trials.check(trial, { method: req.method, bucket, key, query, headers: req.headers, makeError });
        auth.trial = trial;
      } else if (account) {
        facts = this.accounts.check(account, { method: req.method, bucket, key, query, headers: req.headers, makeError });
        auth.account = account;
      }
      if (this.readOnlyKeys?.has(auth.accessKey) && req.method !== 'GET' && req.method !== 'HEAD') {
        throw new S3Error('AccessDenied', 'This is a read-only demo key: it can browse and download, but not upload or delete.', 403);
      }
      if (req.method === 'PUT' && key && (trial || account) && facts?.incoming > 0) this.checkRoom(facts.incoming);
      if (req.method === 'PUT' && key) {
        // Every upload goes through Spool's upload rule (and its circuit on X Layer, once taped out).
        const d = this.enforceRule({
          // A hosted account's key is a scoped key, like a test key: its own buckets, up to its limit.
          owner: !trial && !account, testKey: !!trial || !!account, agentPaid: false,
          keyActive: !!facts?.keyActive, fitsQuota: !!facts?.fitsQuota, sizeOk: !!facts?.sizeOk, ownBucket: !!facts?.ownBucket,
          paused: this.uploadsPaused,
        }, facts);
        this.receiptHeaders(res, d.entry);
        // Hold the test key's quota for this upload until it finishes (parallel parts would each see the old total).
        if (trial && facts?.incoming > 0) release = this.trials.reserve(trial.bucket, facts.incoming);
        if (account && facts?.incoming > 0) release = this.accounts.reserve(account, facts.incoming);
      }
      await this.dispatch(req, res, { bucket, key, query, auth });
    } catch (e) {
      this.sendError(res, e, bucket, key, requestId, req);
    } finally {
      release?.();
      this.log(`${req.method} ${rawPath}${rawQuery ? '?' + rawQuery.split('&').filter((p) => !p.startsWith('X-Amz-')).join('&') : ''} -> ${res.statusCode} ${Date.now() - t0}ms`);
    }
  }

  route(req, rawPath) {
    const decode = (s) => { try { return decodeURIComponent(s); } catch { throw new S3Error('InvalidURI', 'Couldn\'t parse the specified URI.'); } };
    const host = (req.headers.host || '').split(':')[0].toLowerCase();
    if (this.baseDomain && host.endsWith('.' + this.baseDomain)) {
      return { bucket: host.slice(0, -(this.baseDomain.length + 1)), key: decode(rawPath.slice(1)), vhost: true };
    }
    const path = rawPath.slice(1);
    const i = path.indexOf('/');
    if (i < 0) return { bucket: decode(path), key: '' };
    return { bucket: decode(path.slice(0, i)), key: decode(path.slice(i + 1)) };
  }

  preflight(req, res) {
    res.writeHead(200, {
      'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, HEAD',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '3600',
    });
    res.end();
  }

  sendXml(res, status, body, headers = {}) {
    const buf = Buffer.from(body);
    res.writeHead(status, { 'Content-Type': 'application/xml', 'Content-Length': buf.length, ...headers });
    res.end(buf);
  }

  sendError(res, e, bucket, key, requestId, req) {
    const known = e instanceof S3Error || e instanceof AuthError || e instanceof BodyError;
    if (!known) this.log('internal error', e);
    const status = known ? e.status : 500;
    const code = known ? e.code : 'InternalError';
    const message = known ? e.message : 'We encountered an internal error. Please try again.';
    if (res.headersSent) { res.destroy(e); return; }
    if (req?.method === 'HEAD') { res.writeHead(status, { 'x-amz-error-code': code }); res.end(); return; }
    const extra = Object.entries(e.extra || {}).map(([k, v]) => el(k, v));
    this.sendXml(res, status, doc('Error', [el('Code', code), el('Message', message), ...extra,
      el('Resource', '/' + [bucket, key].filter(Boolean).join('/')), el('RequestId', requestId)], null));
    // Drain an unread request body so the connection can be reused.
    req?.resume?.();
  }

  needBucket(bucket) {
    const b = this.catalog.bucket(bucket);
    if (!b) throw notFoundBucket(bucket);
    return b;
  }

  async dispatch(req, res, ctx) {
    const { bucket, key, query } = ctx;
    const m = req.method;
    if (!bucket) {
      if (m === 'GET') return this.listBuckets(res, ctx);
      throw new S3Error('MethodNotAllowed', 'The specified method is not allowed against this resource.', 405);
    }
    if (!key) {
      if (m === 'PUT') return this.createBucket(req, res, ctx);
      if (m === 'HEAD') { this.needBucket(bucket); res.writeHead(200, { 'x-amz-bucket-region': this.region }); return res.end(); }
      if (m === 'DELETE') return this.deleteBucket(res, ctx);
      if (m === 'POST' && query.has('delete')) return this.deleteObjects(req, res, ctx);
      if (m === 'GET') return this.bucketGet(res, ctx);
      throw new S3Error('MethodNotAllowed', 'The specified method is not allowed against this resource.', 405);
    }
    if (m === 'PUT' && query.has('partNumber') && query.has('uploadId')) return this.uploadPart(req, res, ctx);
    if (m === 'PUT' && req.headers['x-amz-copy-source']) return this.copyObject(req, res, ctx);
    if (m === 'PUT') return this.putObject(req, res, ctx);
    if (m === 'POST' && query.has('uploads')) return this.createMultipart(req, res, ctx);
    if (m === 'POST' && query.has('uploadId')) return this.completeMultipart(req, res, ctx);
    if (m === 'DELETE' && query.has('uploadId')) return this.abortMultipart(res, ctx);
    if (m === 'GET' && query.has('uploadId')) return this.listParts(res, ctx);
    if (m === 'GET' || m === 'HEAD') {
      if (query.has('tagging')) return this.sendXml(res, 200, doc('Tagging', [el('TagSet', [])]));
      if (query.has('acl')) return this.sendXml(res, 200, this.aclXml());
      return this.getObject(req, res, ctx);
    }
    if (m === 'DELETE') return this.deleteObject(res, ctx);
    throw new S3Error('NotImplemented', 'A header or query you provided implies functionality that is not implemented.', 501);
  }

  // ---------- buckets ----------
  listBuckets(res, ctx = {}) {
    const only = ctx.auth?.trial ? [ctx.auth.trial.bucket] : ctx.auth?.account ? ctx.auth.account.buckets : null;
    const hideScoped = this.readOnlyKeys?.has(ctx.auth?.accessKey);
    const buckets = [...this.catalog.buckets.entries()].filter(([name]) => (!only || only.includes(name)) && !(hideScoped && this.isScopedBucket(name))).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, b]) => el('Bucket', [el('Name', name), el('CreationDate', isoDate(b.created))]));
    this.sendXml(res, 200, doc('ListAllMyBucketsResult', [this.ownerXml(), el('Buckets', buckets)]));
  }

  ownerXml() { return el('Owner', [el('ID', 'spool'), el('DisplayName', 'spool')]); }

  aclXml() {
    return doc('AccessControlPolicy', [this.ownerXml(), el('AccessControlList', [
      `<Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>spool</ID><DisplayName>spool</DisplayName></Grantee><Permission>FULL_CONTROL</Permission></Grant>`])]);
  }

  async createBucket(req, res, ctx) {
    const { bucket } = ctx;
    await readSmallBody(req, null, 64 * 1024).catch(() => {});
    if (!BUCKET_RE.test(bucket) || bucket.includes('..')) throw new S3Error('InvalidBucketName', 'The specified bucket is not valid.');
    const acl = req.headers['x-amz-acl'] || '';
    const policy = /public-read/.test(acl) || req.headers['x-spool-public'] === 'true' ? 'public' : 'private';
    if (!this.catalog.createBucket(bucket, policy)) {
      throw new S3Error('BucketAlreadyOwnedByYou', 'Your previous request to create the named bucket succeeded and you already own it.', 409);
    }
    if (ctx.auth?.account) this.accounts.addBucket(ctx.auth.account, bucket);
    this.note('create-bucket', { bucket, policy });
    res.writeHead(200, { Location: '/' + bucket });
    res.end();
  }

  deleteBucket(res, { bucket }) {
    const b = this.needBucket(bucket);
    if (b.objects.size) throw new S3Error('BucketNotEmpty', 'The bucket you tried to delete is not empty', 409);
    this.catalog.deleteBucket(bucket);
    const owner = this.accounts?.ownerOf(bucket);
    if (owner) this.accounts.removeBucket(owner, bucket);
    this.note('delete-bucket', { bucket });
    res.writeHead(204); res.end();
  }

  bucketGet(res, ctx) {
    const { bucket, query } = ctx;
    const b = this.needBucket(bucket);
    if (query.has('location')) {
      const region = this.region === 'us-east-1' ? '' : this.region;
      return this.sendXml(res, 200, `<?xml version="1.0" encoding="UTF-8"?>\n<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${region}</LocationConstraint>`);
    }
    if (query.has('versioning')) return this.sendXml(res, 200, doc('VersioningConfiguration', []));
    if (query.has('acl')) return this.sendXml(res, 200, this.aclXml());
    if (query.has('uploads')) return this.listUploads(res, ctx);
    if (query.has('policy')) throw new S3Error('NoSuchBucketPolicy', 'The bucket policy does not exist', 404);
    if (query.has('cors')) throw new S3Error('NoSuchCORSConfiguration', 'The CORS configuration does not exist', 404);
    if (query.has('lifecycle')) throw new S3Error('NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist', 404);
    if (query.has('tagging')) throw new S3Error('NoSuchTagSet', 'The TagSet does not exist', 404);
    if (query.has('object-lock')) throw new S3Error('ObjectLockConfigurationNotFoundError', 'Object Lock configuration does not exist for this bucket', 404);
    if (query.has('encryption')) {
      return this.sendXml(res, 200, doc('ServerSideEncryptionConfiguration', [el('Rule', [el('ApplyServerSideEncryptionByDefault', [el('SSEAlgorithm', 'AES256')])])]));
    }
    if (query.has('website') || query.has('replication') || query.has('logging') || query.has('notification') || query.has('requestPayment') || query.has('accelerate')) {
      return this.sendXml(res, 200, doc(query.has('logging') ? 'BucketLoggingStatus' : query.has('notification') ? 'NotificationConfiguration' : query.has('requestPayment') ? 'RequestPaymentConfiguration' : query.has('accelerate') ? 'AccelerateConfiguration' : 'Configuration', query.has('requestPayment') ? [el('Payer', 'BucketOwner')] : []));
    }
    if (query.has('versions')) return this.listObjects(res, ctx, b, 'versions');
    return this.listObjects(res, ctx, b, query.get('list-type') === '2' ? 2 : 1);
  }

  listObjects(res, { bucket, query }, b, version) {
    const urlEnc = query.get('encoding-type') === 'url';
    const enc = (s) => (urlEnc ? encodeURIComponent(s).replace(/%2F/g, '/') : s);
    const prefix = query.get('prefix') || '';
    const delimiter = query.get('delimiter') || '';
    const maxKeys = Math.max(0, Math.min(1000, parseInt(query.get('max-keys') ?? '1000', 10) || 0));
    let startAfter = '';
    if (version === 2) {
      const token = query.get('continuation-token');
      startAfter = token ? Buffer.from(token, 'base64url').toString('utf8') : (query.get('start-after') || '');
    } else if (version === 'versions') {
      startAfter = query.get('key-marker') || '';
    } else {
      startAfter = query.get('marker') || '';
    }
    const r = maxKeys === 0 ? { contents: [], prefixes: [], truncated: false, next: '' } : this.catalog.list(bucket, { prefix, delimiter, startAfter, maxKeys });
    const objXml = (k, e, tag = 'Contents', extra = []) => el(tag, [el('Key', enc(k)), ...extra, el('LastModified', isoDate(e.mtime)), el('ETag', `"${e.etag}"`),
      el('Size', e.size), el('StorageClass', 'STANDARD'), ...(version === 2 && query.get('fetch-owner') !== 'true' ? [] : [this.ownerXml()])]);
    const common = r.prefixes.map((p) => el('CommonPrefixes', [el('Prefix', enc(p))]));
    const head = [el('Name', bucket), el('Prefix', enc(prefix)), ...(delimiter ? [el('Delimiter', enc(delimiter))] : []), el('MaxKeys', maxKeys)];
    if (urlEnc) head.push(el('EncodingType', 'url'));
    if (version === 2) {
      const body = [...head, el('KeyCount', r.contents.length + r.prefixes.length), el('IsTruncated', r.truncated)];
      if (query.get('continuation-token')) body.push(el('ContinuationToken', query.get('continuation-token')));
      if (query.get('start-after')) body.push(el('StartAfter', enc(query.get('start-after'))));
      if (r.truncated) body.push(el('NextContinuationToken', Buffer.from(r.next).toString('base64url')));
      return this.sendXml(res, 200, doc('ListBucketResult', [...body, ...r.contents.map(([k, e]) => objXml(k, e)), ...common]));
    }
    if (version === 'versions') {
      const body = [...head, el('KeyMarker', startAfter), el('VersionIdMarker', ''), el('IsTruncated', r.truncated)];
      if (r.truncated) body.push(el('NextKeyMarker', enc(r.next)), el('NextVersionIdMarker', 'null'));
      const vers = r.contents.map(([k, e]) => objXml(k, e, 'Version', [el('VersionId', 'null'), el('IsLatest', true)]));
      return this.sendXml(res, 200, doc('ListVersionsResult', [...body, ...vers, ...common]));
    }
    const body = [...head, el('Marker', enc(startAfter)), el('IsTruncated', r.truncated)];
    if (r.truncated && delimiter) body.push(el('NextMarker', enc(r.next)));
    return this.sendXml(res, 200, doc('ListBucketResult', [...body, ...r.contents.map(([k, e]) => objXml(k, e)), ...common]));
  }

  // ---------- objects ----------
  async putObject(req, res, { bucket, key, auth }) {
    this.needBucket(bucket);
    if (Buffer.byteLength(key) > 1024) throw new S3Error('KeyTooLongError', 'Your key is too long');
    const contentType = req.headers['content-type'] || 'binary/octet-stream';
    const body = decodeBody(req, auth);
    await this.beginWrite();
    let entry, digest, stored;
    try {
      stored = await this.store(bucket, key, body, contentType);
      digest = body.result();
      try {
        checkDigests(digest, req, auth.payloadHash);
      } catch (e) {
        this.scheduleRelease(stored.objects);
        throw e;
      }
      const { meta, extra } = metaFrom(req.headers);
      entry = {
        ref: stored.ref, objects: stored.objects, size: digest.size, etag: digest.md5hex, contentType,
        mtime: Date.now(), meta, extra, sealed: stored.sealed, crc32: digest.crc32,
      };
      this.scheduleRelease(this.catalog.putEntry(bucket, key, entry));
    } finally {
      this.endWrite();
    }
    this.note('put', { bucket, key, size: digest.size, ref: stored.ref, sealed: !!stored.sealed });
    const headers = { ETag: `"${entry.etag}"` };
    if (req.headers['x-amz-checksum-crc32'] || digest.trailers['x-amz-checksum-crc32']) headers['x-amz-checksum-crc32'] = digest.crc32;
    if (stored.sealed) headers['x-amz-server-side-encryption'] = 'AES256';
    res.writeHead(200, headers);
    res.end();
  }

  objectHeaders(entry) {
    const h = {
      'Content-Type': entry.contentType, ETag: `"${entry.etag}"`, 'Last-Modified': httpDate(entry.mtime),
      'Accept-Ranges': 'bytes', 'x-spool-ref': entry.ref, ...entry.meta,
    };
    for (const [k, v] of Object.entries(entry.extra || {})) h[k] = v;
    if (entry.sealed) h['x-amz-server-side-encryption'] = 'AES256';
    // Proxies in front of hosted gateways (e.g. Cloudflare) gzip text responses, which drops Content-Length and
    // weakens the ETag: S3 clients then fail. no-transform tells them to pass object bytes through untouched.
    h['cache-control'] = h['cache-control'] ? `${h['cache-control']}, no-transform` : 'no-transform';
    if (!h['content-encoding']) h['content-encoding'] = 'identity'; // proxies skip compressing responses that declare an encoding
    return h;
  }

  async getObject(req, res, { bucket, key, query }) {
    const b = this.needBucket(bucket);
    const entry = b.objects.get(key);
    if (!entry) throw notFoundKey(key);
    const headers = this.objectHeaders(entry);
    const wantChecksum = req.headers['x-amz-checksum-mode'] === 'ENABLED' && entry.crc32;
    for (const [q, h] of [['response-content-type', 'Content-Type'], ['response-content-disposition', 'content-disposition'],
      ['response-cache-control', 'cache-control'], ['response-content-encoding', 'content-encoding'],
      ['response-content-language', 'content-language'], ['response-expires', 'expires']]) {
      if (query.has(q)) headers[h] = query.get(q);
    }
    if (!/no-transform/.test(headers['cache-control'] || '')) headers['cache-control'] = `${headers['cache-control'] ? headers['cache-control'] + ', ' : ''}no-transform`;
    // Conditional requests.
    const inm = req.headers['if-none-match'];
    const im = req.headers['if-match'];
    if (im && im !== '*' && !im.split(',').map((s) => s.trim().replace(/"/g, '')).includes(entry.etag)) {
      throw new S3Error('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold', 412);
    }
    if (inm && (inm === '*' || inm.split(',').map((s) => s.trim().replace(/"/g, '')).includes(entry.etag))) {
      res.writeHead(304, { ETag: headers.ETag, 'Last-Modified': headers['Last-Modified'] }); return res.end();
    }
    const ims = req.headers['if-modified-since'];
    if (!inm && ims && Date.parse(ims) >= Math.floor(entry.mtime / 1000) * 1000) {
      res.writeHead(304, { ETag: headers.ETag, 'Last-Modified': headers['Last-Modified'] }); return res.end();
    }
    let range = null;
    if (query.has('partNumber')) {
      if (query.get('partNumber') !== '1') throw new S3Error('InvalidPartNumber', 'The requested partnumber is not satisfiable', 416);
    } else {
      range = parseRange(req.headers.range, entry.size);
    }
    if (range === 'invalid') {
      throw new S3Error('InvalidRange', 'The requested range is not satisfiable', 416, { RangeRequested: req.headers.range, ActualObjectSize: entry.size });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : entry.size;
    headers['Content-Length'] = end - start;
    if (range) headers['Content-Range'] = `bytes ${start}-${end - 1}/${entry.size}`;
    else if (wantChecksum) headers['x-amz-checksum-crc32'] = entry.crc32; // full-object checksums only make sense for full reads
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    this.note('get', { bucket, key, bytes: end - start });
    for await (const chunk of this.readEntry(entry, start, end)) {
      if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
    }
    res.end();
  }

  deleteObject(res, { bucket, key }) {
    this.needBucket(bucket);
    const r = this.catalog.removeEntry(bucket, key);
    if (r) { this.scheduleRelease(r.freed); this.note('delete', { bucket, key, freed: r.freed.length, kept: r.entry.objects.length - r.freed.length }); }
    res.writeHead(204); res.end();
  }

  async deleteObjects(req, res, { bucket, auth }) {
    this.needBucket(bucket);
    const xml = (await readSmallBody(req, auth, 2 << 20)).toString('utf8');
    const quiet = text(xml, 'Quiet') === 'true';
    const out = [];
    let freedTotal = 0;
    for (const obj of blocks(xml, 'Object')) {
      const k = text(obj, 'Key');
      if (k === undefined) continue;
      const r = this.catalog.removeEntry(bucket, k);
      if (r) { this.scheduleRelease(r.freed); freedTotal += r.freed.length; }
      if (!quiet) out.push(el('Deleted', [el('Key', k)]));
    }
    this.note('delete', { bucket, count: blocks(xml, 'Object').length, freed: freedTotal });
    this.sendXml(res, 200, doc('DeleteResult', out));
  }

  async copyObject(req, res, { bucket, key, auth }) {
    this.needBucket(bucket);
    await readSmallBody(req, auth, 64 * 1024);
    let src = req.headers['x-amz-copy-source'];
    src = decodeURIComponent(src.split('?')[0]).replace(/^\//, '');
    const i = src.indexOf('/');
    const sb = src.slice(0, i), sk = src.slice(i + 1);
    const srcBucket = this.catalog.bucket(sb);
    if (!srcBucket) throw notFoundBucket(sb);
    const srcEntry = srcBucket.objects.get(sk);
    if (!srcEntry) throw notFoundKey(sk);
    const replace = (req.headers['x-amz-metadata-directive'] || 'COPY').toUpperCase() === 'REPLACE';
    if (!replace && sb === bucket && sk === key) {
      throw new S3Error('InvalidRequest', 'This copy request is illegal because it is trying to copy an object to itself without changing the object\'s metadata, storage class, website redirect location or encryption attributes.');
    }
    const { meta, extra } = replace ? metaFrom(req.headers) : { meta: srcEntry.meta, extra: srcEntry.extra };
    const contentType = replace ? (req.headers['content-type'] || srcEntry.contentType) : srcEntry.contentType;
    let entry;
    await this.beginWrite();
    try {
    if (!!srcEntry.sealed === this.isSealed(bucket)) {
      // Zero-copy: the new key points at the same stored objects; refcounts keep both safe.
      entry = { ...srcEntry, meta, extra, contentType, mtime: Date.now() };
      this.note('copy', { bucket, key, from: `${sb}/${sk}`, zeroCopy: true });
    } else {
      const stored = await this.store(bucket, key, this.readEntry(srcEntry, 0, srcEntry.size), contentType);
      entry = { ...srcEntry, ref: stored.ref, objects: stored.objects, sealed: stored.sealed, meta, extra, contentType, mtime: Date.now() };
      this.note('copy', { bucket, key, from: `${sb}/${sk}`, zeroCopy: false });
    }
    this.scheduleRelease(this.catalog.putEntry(bucket, key, entry));
    } finally {
      this.endWrite();
    }
    this.sendXml(res, 200, doc('CopyObjectResult', [el('LastModified', isoDate(entry.mtime)), el('ETag', `"${entry.etag}"`)]));
  }

  // ---------- x402: pay-per-upload for agents without keys ----------
  async x402Put(req, res, { bucket, key, rawPath }) {
    const len = Number(req.headers['content-length']);
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const resource = `${proto}://${req.headers.host}${rawPath}`;
    const send = (status, obj, headers = {}) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length, ...headers });
      res.end(b);
      req.resume();
    };
    if (!Number.isSafeInteger(len) || len < 0) return send(411, { error: 'Content-Length is required to price the upload' });
    if (len > 100 * 1024 * 1024) return send(413, { error: 'x402 uploads are limited to 100 MiB' });
    const requirement = this.x402.requirement(resource, len);
    const header = req.headers['x-payment'];
    if (!header) { this.note('x402-quote', { size: len }); return send(402, this.x402.challenge(resource, len)); }
    let payment;
    try { payment = await this.x402.verify(header, requirement); }
    catch (e) { this.note('x402-rejected', { size: len }); return send(402, this.x402.challenge(resource, len, e.message)); }
    // Paying yourself moves nothing, so it isn't counted as a payment.
    if (payment.payer?.toLowerCase() === String(this.x402.payTo).toLowerCase()) {
      return send(402, this.x402.challenge(resource, len, 'this wallet is the one being paid; pay from a different wallet'));
    }
    try { this.checkRoom(len); } catch (e) { return send(e.status, { error: e.message }); }
    let decision;
    try {
      decision = this.enforceRule({ owner: false, testKey: false, agentPaid: true, keyActive: false, fitsQuota: false, sizeOk: len <= 100 * 1024 * 1024, ownBucket: bucket === this.x402.bucket, paused: this.uploadsPaused });
    } catch (e) { return send(e.status || 403, { error: e.message }); }
    // Collect the payment on X Layer before storing anything, when this gateway has a settler wallet for gas.
    let settlement = null;
    if (this.settler) {
      const auth = payment.payload?.payload || {};
      try { settlement = await this.settler.settle(auth.authorization, auth.signature); }
      catch (e) {
        this.note('x402-rejected', { size: len });
        return send(402, this.x402.challenge(resource, len, `payment could not be collected: ${e.message}`));
      }
    }
    if (!this.catalog.bucket(bucket)) this.catalog.createBucket(bucket, 'private');
    res.setHeader('X-PAYMENT-RESPONSE', Buffer.from(JSON.stringify({
      success: true, network: 'eip155:196', payer: payment.payer,
      transaction: settlement?.transaction || null, settlement: settlement ? 'settled' : 'pending',
    })).toString('base64'));
    res.setHeader('Access-Control-Expose-Headers', 'ETag, X-PAYMENT-RESPONSE, x-spool-decision, x-spool-receipt, x-spool-rule-input');
    this.receiptHeaders(res, decision.entry);
    await this.putObject(req, res, { bucket, key, auth: { payloadHash: 'UNSIGNED-PAYLOAD' } });
    this.note(settlement ? 'x402-collected' : 'x402-paid', { bucket, key, size: len, payer: payment.payer, amount: payment.value, transaction: settlement?.transaction });
    if (!settlement) settlement = await this.x402.settle(payment, requirement);
    await this.x402.record({ bucket, key, bytes: len, payer: payment.payer, amount: payment.value, nonce: payment.nonce, settlement });
    if (settlement?.transaction) {
      const c = (this.catalog.payments ??= { collected: 0, atomic: '0', last: [] });
      c.collected++; c.atomic = (BigInt(c.atomic) + BigInt(payment.value)).toString();
      c.last.push({ t: Date.now(), amount: payment.value, payer: payment.payer, transaction: settlement.transaction }); c.last = c.last.slice(-20);
      this.catalog.save();
    }
  }

  // ---------- multipart ----------
  uploadDir(id) { return join(this.dataDir, 'uploads', id); }

  needUpload(id, bucket, key) {
    const u = this.catalog.uploads.get(id);
    if (!u || u.bucket !== bucket || u.key !== key) throw new S3Error('NoSuchUpload', 'The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.', 404, { UploadId: id });
    return u;
  }

  async createMultipart(req, res, { bucket, key, auth }) {
    this.needBucket(bucket);
    await readSmallBody(req, auth, 64 * 1024);
    const id = randomBytes(24).toString('base64url');
    const { meta, extra } = metaFrom(req.headers);
    this.catalog.uploads.set(id, { bucket, key, created: Date.now(), contentType: req.headers['content-type'] || 'binary/octet-stream', meta, extra, parts: new Map() });
    this.catalog.save();
    await mkdir(this.uploadDir(id), { recursive: true });
    this.sendXml(res, 200, doc('InitiateMultipartUploadResult', [el('Bucket', bucket), el('Key', key), el('UploadId', id)]));
  }

  async uploadPart(req, res, { bucket, key, query, auth }) {
    const id = query.get('uploadId');
    const u = this.needUpload(id, bucket, key);
    const n = parseInt(query.get('partNumber'), 10);
    if (!(n >= 1 && n <= 10000)) throw new S3Error('InvalidArgument', 'Part number must be an integer between 1 and 10000, inclusive');
    const body = decodeBody(req, auth);
    const file = join(this.uploadDir(id), `${n}.${randomBytes(4).toString('hex')}`);
    await mkdir(this.uploadDir(id), { recursive: true });
    try {
      await pipeline(body, createWriteStream(file));
      const d = body.result();
      checkDigests(d, req, auth.payloadHash);
      const old = u.parts.get(n);
      u.parts.set(n, { size: d.size, etag: d.md5hex, file, crc32: d.crc32, mtime: Date.now() });
      if (old && old.file !== file) await rm(old.file, { force: true });
      this.catalog.save();
      const headers = { ETag: `"${d.md5hex}"` };
      if (req.headers['x-amz-checksum-crc32'] || d.trailers['x-amz-checksum-crc32']) headers['x-amz-checksum-crc32'] = d.crc32;
      res.writeHead(200, headers);
      res.end();
    } catch (e) {
      await rm(file, { force: true });
      throw e;
    }
  }

  async completeMultipart(req, res, { bucket, key, query, auth }) {
    const id = query.get('uploadId');
    const u = this.needUpload(id, bucket, key);
    const xml = (await readSmallBody(req, auth, 4 << 20)).toString('utf8');
    const wanted = blocks(xml, 'Part').map((p) => ({ n: parseInt(text(p, 'PartNumber'), 10), etag: (text(p, 'ETag') || '').replace(/"/g, '') }));
    if (!wanted.length) throw new S3Error('MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema.');
    let prev = 0;
    const parts = [];
    for (const w of wanted) {
      if (w.n <= prev) throw new S3Error('InvalidPartOrder', 'The list of parts was not in ascending order. Parts must be ordered by part number.');
      prev = w.n;
      const p = u.parts.get(w.n);
      if (!p || p.etag !== w.etag) throw new S3Error('InvalidPart', 'One or more of the specified parts could not be found.', 400, { PartNumber: w.n });
      parts.push(p);
    }
    // Storing a large object on TapeRelay can take a while: answer 200 now and keep the connection alive with
    // whitespace, the same way S3 does. Errors after this point are sent as an <Error> document in the 200 body.
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.write('<?xml version="1.0" encoding="UTF-8"?>\n');
    const ka = setInterval(() => res.write(' '), KEEPALIVE_MS);
    await this.beginWrite();
    try {
      async function* concat() {
        for (const p of parts) for await (const c of createReadStream(p.file, { highWaterMark: 1 << 20 })) yield c;
      }
      const stored = await this.store(bucket, key, concat(), u.contentType);
      const md5s = Buffer.concat(parts.map((p) => Buffer.from(p.etag, 'hex')));
      const etag = `${createHash('md5').update(md5s).digest('hex')}-${parts.length}`;
      const size = parts.reduce((a, p) => a + p.size, 0);
      const entry = { ref: stored.ref, objects: stored.objects, size, etag, contentType: u.contentType, mtime: Date.now(), meta: u.meta, extra: u.extra, sealed: stored.sealed, parts: parts.length };
      this.scheduleRelease(this.catalog.putEntry(bucket, key, entry));
      this.catalog.uploads.delete(id);
      this.catalog.save();
      await rm(this.uploadDir(id), { recursive: true, force: true });
      this.note('put', { bucket, key, size, ref: stored.ref, sealed: !!stored.sealed, multipart: parts.length });
      clearInterval(ka);
      res.end(`<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${el('Location', `/${bucket}/${key}`)}${el('Bucket', bucket)}${el('Key', key)}${el('ETag', `"${etag}"`)}</CompleteMultipartUploadResult>`);
    } catch (e) {
      clearInterval(ka);
      this.log('complete multipart failed', e);
      res.end(`<Error>${el('Code', 'InternalError')}${el('Message', 'Storing the object failed: ' + (e.message || 'unknown error'))}</Error>`);
    } finally {
      this.endWrite();
    }
  }

  async abortMultipart(res, { bucket, key, query }) {
    const id = query.get('uploadId');
    this.needUpload(id, bucket, key);
    this.catalog.uploads.delete(id);
    this.catalog.save();
    await rm(this.uploadDir(id), { recursive: true, force: true });
    res.writeHead(204); res.end();
  }

  listParts(res, { bucket, key, query }) {
    const id = query.get('uploadId');
    const u = this.needUpload(id, bucket, key);
    const marker = parseInt(query.get('part-number-marker') || '0', 10);
    const max = Math.min(1000, parseInt(query.get('max-parts') || '1000', 10));
    const all = [...u.parts.entries()].sort((a, b) => a[0] - b[0]).filter(([n]) => n > marker);
    const page = all.slice(0, max);
    const truncated = all.length > page.length;
    this.sendXml(res, 200, doc('ListPartsResult', [el('Bucket', bucket), el('Key', key), el('UploadId', id),
      el('PartNumberMarker', marker), el('NextPartNumberMarker', page.length ? page[page.length - 1][0] : marker), el('MaxParts', max), el('IsTruncated', truncated),
      ...page.map(([n, p]) => el('Part', [el('PartNumber', n), el('LastModified', isoDate(p.mtime)), el('ETag', `"${p.etag}"`), el('Size', p.size)]))]));
  }

  listUploads(res, { bucket, query }) {
    const prefix = query.get('prefix') || '';
    const ups = [...this.catalog.uploads.entries()].filter(([, u]) => u.bucket === bucket && u.key.startsWith(prefix))
      .sort((a, b) => (a[1].key < b[1].key ? -1 : 1));
    this.sendXml(res, 200, doc('ListMultipartUploadsResult', [el('Bucket', bucket), el('KeyMarker', ''), el('UploadIdMarker', ''), el('Prefix', prefix),
      el('MaxUploads', 1000), el('IsTruncated', false),
      ...ups.map(([id, u]) => el('Upload', [el('Key', u.key), el('UploadId', id), el('Initiated', isoDate(u.created)), el('StorageClass', 'STANDARD')]))]));
  }

  // ---------- console API ----------
  /**
   * Browser pages only: if SPOOL_PUBLIC_URL is set (e.g. https://spoolhq.xyz) and someone opens the landing page or
   * console on another host name (like the raw onrender.com address), send them to the public one. S3 API calls are
   * never redirected, so tools already pointed at the old address keep working.
   */
  redirectToPublicHost(req, res, rawPath, rawQuery) {
    const pub = this.publicUrl;
    if (!pub || req.method !== 'GET' || req.headers.authorization) return false;
    const page = rawPath === '/console' || rawPath === '/console/' || rawPath === '/verify' || rawPath === '/verify/' ||
      rawPath === '/docs' || rawPath === '/docs/' ||
      (rawPath === '/' && !rawQuery && /text\/html/.test(req.headers.accept || ''));
    if (!page) return false;
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (!host || host === pub.host || host.startsWith('localhost') || host.startsWith('127.')) return false;
    res.writeHead(301, { Location: pub.origin + rawPath + (rawQuery ? '?' + rawQuery : ''), 'Content-Length': 0 });
    res.end();
    return true;
  }

  /**
   * Decide an upload with Spool's upload rule. Both the plain-code rule and the circuit's answer read from X Layer
   * must allow it; if they ever disagree, the upload is refused and the disagreement is counted.
   */
  enforceRule(bits, facts = null) {
    const d = this.policy.decide(bits);
    d.entry = this.decisions?.add({ input: d.input, allow: d.allow, onChain: d.onChain }) || null;
    const s = (this.ruleStats ??= { decided: 0, allowed: 0, denied: 0, byCircuit: 0, disagreements: 0 });
    s.decided++; if (d.onChain) s.byCircuit++;
    if (d.circuit !== null && d.circuit !== d.mirror) s.disagreements++;
    if (d.allow) { s.allowed++; return d; }
    s.denied++;
    if (bits.paused) throw new S3Error('AccessDenied', 'Uploads are paused on this gateway for now.', 503);
    if (d.mirror && d.circuit === false) throw new S3Error('AccessDenied', 'The upload rule on X Layer refused this upload.', 403);
    if (facts?.account) {
      if (!facts.lengthKnown || !bits.sizeOk) throw new S3Error(facts.lengthKnown ? 'EntityTooLarge' : 'MissingContentLength', facts.lengthKnown ? 'One upload can be up to 5 GB. Use a multipart upload for bigger files.' : 'Uploads need a Content-Length.', facts.lengthKnown ? 400 : 411);
      if (!bits.fitsQuota) throw new S3Error('QuotaExceeded', `Your account is full: ${(facts.freeBytes / 2 ** 30).toFixed(0)} GB are free, and your balance (${fromAtomic(facts.balance)} USD₮0) covers the rest. Top up in the console, or delete something.`, 403);
    }
    if (bits.testKey && !bits.keyActive) throw new S3Error('AccessDenied', 'This test key has expired. Get a new one at the website.', 403);
    if (bits.testKey && facts && !facts.lengthKnown) throw new S3Error('MissingContentLength', 'Uploads with a test key need a Content-Length.', 411);
    if (bits.testKey && !bits.fitsQuota) throw new S3Error('QuotaExceeded', `This test key holds up to ${Math.round((facts?.quota || 0) / (1 << 20))} MiB. Delete something first.`, 403);
    if (bits.testKey && !bits.sizeOk) throw new S3Error('MissingContentLength', 'Uploads with a test key need a Content-Length.', 411);
    throw new S3Error('AccessDenied', 'Spool\'s upload rule does not allow this upload.', 403);
  }

  /** The upload's receipt: which entry of the public decision log decided it. */
  receiptHeaders(res, e) {
    if (!e) return;
    res.setHeader('x-spool-decision', String(e.n));
    res.setHeader('x-spool-receipt', e.h);
    res.setHeader('x-spool-rule-input', String(e.input));
  }

  decisionsView(q) {
    if (!this.decisions) return { error: 'no decision log on this gateway' };
    const v = this.decisions.view({ after: Number(q.get('after')) || 0, limit: Math.min(Number(q.get('limit')) || 1000, 1000) });
    const p = this.policy.describe();
    return { rule: { circuit: p.circuit, version: p.version, inputs: p.inputs, netlistKeccak: p.netlistKeccak }, ...v };
  }

  policyStatus() {
    return { ...this.policy.describe(), record: this.catalog.policy || null, paused: !!this.uploadsPaused, decisions: this.ruleStats || { decided: 0, allowed: 0, denied: 0, byCircuit: 0, disagreements: 0 } };
  }

  /** Buckets that belong to self-serve test keys: private to their key and the owner, hidden from the public demo key. */
  isTrialBucket(name) {
    if (!name) return false;
    for (const t of this.catalog.trials.values()) if (t.bucket === name) return true;
    return /^trial-[0-9a-f]{8}$/.test(name);
  }

  /** Buckets that belong to a test key or a hosted account: hidden from the public read-only demo key. */
  isScopedBucket(name) { return this.isTrialBucket(name) || !!this.accounts?.ownerOf(name); }

  lookupSecret(ak) { return this.credentials.get(ak) ?? this.trials?.secret(ak) ?? this.accounts?.secret(ak) ?? null; }

  clientIp(req) {
    return String(req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
  }

  /** POST /_spool/trial: a self-serve test key with its own private bucket. No sign-in needed. */
  createTrial(req, res) {
    const send = (status, obj) => { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); };
    req.resume();
    if (!this.trials) return send(404, { error: 'Test keys are turned off on this gateway.' });
    try {
      const t = this.trials.create(this.clientIp(req));
      this.note('trial', { bucket: t.bucket });
      return send(200, { accessKey: t.accessKey, secretKey: t.secretKey, bucket: t.bucket, quota: t.quota, expires: t.expires, endpoint: this.publicUrl?.origin || null });
    } catch (e) {
      return send(e.status || 500, { error: e.message });
    }
  }

  /** Empty and remove expired test buckets. */
  expireTrials() {
    if (!this.trials) return;
    const freed = this.trials.expire();
    if (freed.length) this.scheduleRelease(freed);
  }

  async consolePage(res) { return this.staticPage(res, 'console.html'); }

  /** The files a DeWEB publish would write: Spool's own console, or the objects under a bucket prefix. */
  async dewebFiles(q, req) {
    if (q.get('source') === 'console') {
      const { readFile } = await import('node:fs/promises');
      const endpoint = this.publicUrl?.origin || `https://${String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()}`;
      let html = await readFile(new URL('./console.html', import.meta.url), 'utf8');
      html = html.replace('<head>', `<head>\n<meta name="spool-endpoint" content="${endpoint.replace(/[^A-Za-z0-9:/.\-]/g, '')}">`);
      return [{ path: 'index.html', contentType: 'text/html', bytes: Buffer.from(html) }];
    }
    const bucket = q.get('bucket'), prefix = q.get('prefix') || '';
    let dest = (q.get('dest') || '').replace(/^\/+/, '');
    if (dest && !dest.endsWith('/')) dest += '/';
    const b = this.needBucket(bucket);
    const files = [];
    for (const [key, e] of [...b.objects.entries()].sort(([a], [c]) => (a < c ? -1 : 1))) {
      if (!key.startsWith(prefix) || key.endsWith('/') || !e.size) continue;
      const chunks = [];
      for await (const c of this.readEntry(e, 0, e.size)) chunks.push(c);
      files.push({ path: dest + key.slice(prefix.length), contentType: e.contentType || 'application/octet-stream', bytes: Buffer.concat(chunks) });
      if (files.length > 200) throw new Error('One publish is limited to 200 files.');
    }
    return files;
  }

  async staticPage(res, name) {
    const { readFile } = await import('node:fs/promises');
    const html = await readFile(new URL('./' + name, import.meta.url));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, 'Cache-Control': 'no-cache' });
    res.end(html);
  }

  /** GET /_spool/verify: public check of this gateway against the circuit's records on X Layer (TapeKit). */
  async verifyOnChain(res, rawQuery) {
    const send = (status, obj) => { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); };
    const be = this.backend.describe();
    if (be.kind !== 'taperelay' || !be.account || /devnode|local/i.test(be.network || '')) return send(200, { ok: false, unavailable: true, error: 'This gateway is not running on an X Layer circuit, so there is nothing on chain to check.' });
    this.verifier ??= new (await import('./verify.js')).Verifier({ account: be.account, servers: be.servers });
    const fresh = new URLSearchParams(rawQuery).has('fresh') && (!this.verifier.cache || Date.now() - this.verifier.cache.at > 15_000);
    try { return send(200, await this.verifier.check({ fresh })); }
    catch (e) { return send(502, { ok: false, error: `Could not read X Layer: ${e.message}` }); }
  }

  /** Aggregate, non-sensitive numbers for the public landing page: no keys, bucket names or file names. */
  publicStatus(res) {
    const be = this.backend.describe();
    const k = this.keeper?.last;
    const cp = this.checkpoints?.latest() || null;
    const body = {
      network: be.network, kind: be.kind, account: be.account || null, servers: be.servers || [],
      catalog: this.catalog.stats(),
      keeper: k ? { at: k.at, objects: k.objects, ok: !k.error && Object.values(k.servers || {}).every((s) => s.ok), servers: Object.fromEntries(Object.entries(k.servers || {}).map(([n, v]) => [n, { ok: v.ok, missing: v.missing ?? null }])), repaired: k.repaired || 0 } : null,
      checkpoint: cp ? { at: cp.at, ref: cp.ref } : this.checkpoints?.restoredFrom ? { at: this.checkpoints.restoredFrom.at, ref: this.checkpoints.restoredFrom.ref, restored: true } : null,
      events: this.events.slice(-12).map((e) => ({ t: e.t, type: e.type, size: e.size ?? e.bytes ?? null, sealed: e.sealed ?? null, objects: e.objects ?? null })),
      demo: this.demoKey || null,
      trials: this.trials ? { quotaMiB: Math.round(this.trials.quota / (1 << 20)), days: this.trials.days } : null,
      hosted: this.accounts ? { freeGB: Math.round(this.accounts.freeBytes / 2 ** 30), usdtPerGBMonth: fromAtomic(this.accounts.price), topups: !!(this.x402 && this.settler) } : null,
      x402: this.x402 ? { bucket: this.x402.bucket, payTo: this.x402.payTo, usdtPerMiB: this.x402.perMiB, asset: 'USDT0', network: 'eip155:196', collecting: !!this.settler, settler: this.settler?.address || null, payments: this.catalog.payments || { collected: 0, atomic: '0', last: [] } } : null,
      uptime: Date.now() - this.started,
    };
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
    res.end(b);
  }


  // ---------- storage capacity ----------
  /** Ask every TapeRelay server what this circuit uses and may use, and keep the smallest headroom. */
  async refreshCapacity() {
    try {
      const v = await this.backend.usage?.();
      if (!v) return;
      this.usageCache = { at: Date.now(), value: v };
      let head = Infinity;
      for (const u of Object.values(v)) {
        if (!u || typeof u.used !== 'number') continue;
        // Whichever is larger of the reported quota and the free allowance, so a misread never blocks uploads early.
        const free = typeof u.free === 'number' ? u.free : typeof u.free?.bytes === 'number' ? u.free.bytes : 0;
        const limit = Math.max(typeof u.quota === 'number' ? u.quota : 0, free);
        if (limit > 0) head = Math.min(head, limit - u.used);
      }
      this.capacity = Number.isFinite(head) ? { headroom: head, at: Date.now(), since: 0 } : null;
    } catch { /* keep the last reading */ }
  }

  /** Bytes that still fit on every server, less the margin. Infinity when the servers don't report a quota. */
  roomLeft() {
    if (!this.capacity) return Infinity;
    return this.capacity.headroom - this.capacity.since - CAPACITY_MARGIN;
  }

  /** Refuse an upload that would fill the circuit, instead of letting it fail halfway on TapeRelay. */
  checkRoom(bytes) {
    if (bytes > this.roomLeft()) {
      this.note('full', { size: bytes });
      throw new S3Error('InsufficientStorage', 'Spool\'s storage is full right now, so new uploads are paused while more space is added. Everything already stored is safe and can still be read. Please try again later.', 507);
    }
    if (this.capacity) this.capacity.since += bytes; // counted until the next reading from the servers
  }

  /** Money and new accounts are backed up to TapeRelay right away, not on the next minute's checkpoint. */
  backupSoon() {
    if (!this.checkpoints) return;
    this.catalog.save().then(() => this.checkpoints.maybeRun()).catch(() => {});
  }

  /** Read a small JSON body (sign-up, reports, account actions). */
  async jsonBody(req, max = 16 * 1024) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > max) throw new S3Error('EntityTooLarge', 'Request body too large.', 413); chunks.push(c); }
    if (!n) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new S3Error('MalformedJSON', 'The body must be JSON.', 400); }
  }

  endpointFor(req) {
    return this.publicUrl?.origin || `${req.headers['x-forwarded-proto'] || 'http'}://${String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()}`;
  }

  /** POST /_spool/signup { bucket, public }: open a hosted account. No email, no wallet. Keys are shown once. */
  async signup(req, res) {
    if (!this.accounts) return this.sendJson(res, 404, { error: 'Hosted accounts are turned off on this gateway.' });
    const body = await this.jsonBody(req);
    if (body.terms !== true) return this.sendJson(res, 400, { error: 'Please accept the terms first.' });
    if (this.roomLeft() < 2 ** 30) return this.sendJson(res, 503, { error: 'Sign-ups are paused for a little while as more storage is added. Please try again later.' });
    try {
      const a = this.accounts.create(this.clientIp(req), { bucket: String(body.bucket || '').trim().toLowerCase(), public: body.public === true });
      this.note('account', { bucket: a.buckets[0] });
      this.backupSoon();
      return this.sendJson(res, 200, { account: a.id, accessKey: a.accessKey, secretKey: a.secretKey, buckets: a.buckets, endpoint: this.endpointFor(req), region: this.region, freeGB: Math.round(this.accounts.freeBytes / 2 ** 30) });
    } catch (e) {
      return this.sendJson(res, e.status || 500, { error: e.message });
    }
  }

  /** POST /_spool/account/upgrade, signed with a test key: keep its bucket and files in a new hosted account. */
  async upgradeTrial(req, res, who, trial) {
    if (!this.accounts) return this.sendJson(res, 404, { error: 'Hosted accounts are turned off on this gateway.' });
    const body = await this.jsonBody(req);
    if (body.terms !== true) return this.sendJson(res, 400, { error: 'Please accept the terms first.' });
    try {
      const a = this.accounts.create(this.clientIp(req), { trial: { accessKey: who.accessKey, bucket: trial.bucket } });
      this.note('account', { bucket: trial.bucket, upgraded: true });
      this.backupSoon();
      return this.sendJson(res, 200, { account: a.id, accessKey: a.accessKey, secretKey: a.secretKey, buckets: a.buckets, endpoint: this.endpointFor(req), region: this.region, freeGB: Math.round(this.accounts.freeBytes / 2 ** 30) });
    } catch (e) {
      return this.sendJson(res, e.status || 500, { error: e.message });
    }
  }

  /** /_spool/account[...]: the signed-in account's page, its keys, and top-ups in USD₮0 on X Layer. */
  async accountApi(req, res, rawPath, q, who, account) {
    const send = (status, obj, headers) => this.sendJson(res, status, obj, headers);
    if (rawPath === '/_spool/account' && req.method === 'GET') return send(200, this.accounts.view(account, who.accessKey));
    if (rawPath === '/_spool/account/keys' && req.method === 'POST') {
      const body = await this.jsonBody(req);
      try { const k = this.accounts.addKey(account, body.label || ''); return send(200, k); } catch (e) { return send(e.status || 500, { error: e.message }); }
    }
    if (rawPath === '/_spool/account/keys' && req.method === 'DELETE') {
      try { this.accounts.removeKey(account, q.get('accessKey'), who.accessKey); return send(200, { ok: true }); } catch (e) { return send(e.status || 500, { error: e.message }); }
    }
    if (rawPath === '/_spool/account/topup' && req.method === 'POST') return this.topup(req, res, q, account);
    req.resume();
    return send(404, { error: 'not found' });
  }

  /**
   * POST /_spool/account/topup?amount=5 (signed with the account's key). Without X-PAYMENT it answers 402 with what to
   * sign; with a signed USD₮0 authorization it collects the payment on X Layer first, then adds it to the balance.
   */
  async topup(req, res, q, account) {
    req.resume();
    if (!this.x402 || !this.settler) return this.sendJson(res, 400, { error: 'Top-ups are not open on this gateway yet.' });
    const atomic = toAtomic(q.get('amount') || '');
    if (atomic === null || atomic < 100_000n || atomic > 1_000_000_000n) return this.sendJson(res, 400, { error: 'Top up between 0.10 and 1000 USD₮0.' });
    const resource = `${this.endpointFor(req)}/_spool/account/topup`;
    const requirement = { ...this.x402.requirement(resource, 0), amount: atomic.toString(), maxAmountRequired: atomic.toString(), mimeType: 'application/json', description: `Add ${fromAtomic(atomic)} USD₮0 to a Spool hosted account` };
    const challenge = (error) => ({ x402Version: 2, error, accepts: [requirement] });
    const header = req.headers['x-payment'];
    if (!header) return this.sendJson(res, 402, challenge('X-PAYMENT header is required'));
    let payment;
    try { payment = await this.x402.verify(header, requirement); } catch (e) { return this.sendJson(res, 402, challenge(e.message)); }
    if (payment.payer === String(this.x402.payTo).toLowerCase()) return this.sendJson(res, 402, challenge('this wallet is the one being paid; pay from a different wallet'));
    if (BigInt(payment.value) !== atomic) return this.sendJson(res, 402, challenge('the signed amount does not match the top-up'));
    let settlement;
    const auth = payment.payload?.payload || {};
    try { settlement = await this.settler.settle(auth.authorization, auth.signature); }
    catch (e) { return this.sendJson(res, 402, challenge(`payment could not be collected: ${e.message}`)); }
    this.accounts.credit(account, atomic, { transaction: settlement.transaction, payer: payment.payer });
    const c = (this.catalog.payments ??= { collected: 0, atomic: '0', last: [] });
    c.collected++; c.atomic = (BigInt(c.atomic) + atomic).toString();
    c.last.push({ t: Date.now(), amount: atomic.toString(), payer: payment.payer, transaction: settlement.transaction, kind: 'topup' }); c.last = c.last.slice(-20);
    this.catalog.save();
    this.note('topup', { amount: atomic.toString(), transaction: settlement.transaction });
    this.backupSoon();
    await this.x402.record({ topup: account.id, payer: payment.payer, amount: payment.value, nonce: payment.nonce, settlement });
    return this.sendJson(res, 200, { ok: true, transaction: settlement.transaction, block: settlement.block, balance: fromAtomic(account.balance) },
      { 'X-PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, network: 'eip155:196', payer: payment.payer, transaction: settlement.transaction })).toString('base64') });
  }

  /** POST /_spool/report { bucket, key, reason, contact }: anyone can flag a public file for the owner to look at. */
  async report(req, res) {
    const body = await this.jsonBody(req, 8 * 1024);
    const ip = this.clientIp(req), now = Date.now();
    this.reportTimes ??= new Map();
    const times = (this.reportTimes.get(ip) || []).filter((t) => now - t < 3_600_000);
    if (times.length >= 10) return this.sendJson(res, 429, { error: 'Too many reports from you this hour. Please try again later.' });
    const reason = String(body.reason || '').trim().slice(0, 1000);
    if (!reason) return this.sendJson(res, 400, { error: 'Tell us what is wrong with the file.' });
    times.push(now); this.reportTimes.set(ip, times);
    this.catalog.reports.push({ t: now, bucket: String(body.bucket || '').slice(0, 63), key: String(body.key || '').slice(0, 1024), link: String(body.link || '').slice(0, 500), reason, contact: String(body.contact || '').slice(0, 200) });
    if (this.catalog.reports.length > 300) this.catalog.reports.splice(0, this.catalog.reports.length - 300);
    this.catalog.save();
    this.note('report', {});
    return this.sendJson(res, 200, { ok: true });
  }

  /** Owner only: remove a file (or a whole bucket's files) that broke the rules, and release its data on TapeRelay. */
  async takedown(bucket, key, reason) {
    const b = this.needBucket(bucket);
    const keys = key ? [key] : [...b.objects.keys()];
    const freed = [];
    for (const k of keys) if (b.objects.has(k)) freed.push(...(this.catalog.removeEntry(bucket, k)?.freed || []));
    if (freed.length) this.scheduleRelease(freed);
    this.note('takedown', { bucket, objects: keys.length, reason: reason.slice(0, 200) });
    this.catalog.save();
    return { ok: true, removed: keys.length };
  }

  sendJson(res, status, obj, headers = {}) {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...headers });
    res.end(b);
  }

  async api(req, res, rawPath, rawQuery) {
    const send = (status, obj) => { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length }); res.end(b); };
    if (rawPath === '/_spool/health') return send(200, { ok: true });
    // Everything else needs a valid S3 signature, same keys as the S3 API.
    const who = verifyRequest({ method: req.method, rawPath, rawQuery, headers: req.headers }, (ak) => this.lookupSecret(ak));
    const trial = this.trials?.get(who.accessKey) || null;
    if (trial && trial.expires <= Date.now()) throw new S3Error('AccessDenied', 'This test key has expired. Get a new one at the website.', 403);
    if (this.readOnlyKeys?.has(who.accessKey) && req.method !== 'GET') {
      throw new S3Error('AccessDenied', 'This is a read-only demo key.', 403);
    }
    const q = new URLSearchParams(rawQuery);
    if (trial) {
      if (rawPath === '/_spool/account/upgrade' && req.method === 'POST') return this.upgradeTrial(req, res, who, trial);
      const allowed = rawPath === '/_spool/status' || (rawPath === '/_spool/object' && q.get('bucket') === trial.bucket);
      if (!allowed) throw new S3Error('AccessDenied', 'Test keys can browse their own bucket. Share links, repairs and sweeps need a full account.', 403);
    }
    const account = trial ? null : this.accounts?.byKey(who.accessKey) || null;
    if (account) {
      if (account.suspended) throw new S3Error('AccountProblem', 'This account is suspended. Contact the gateway owner.', 403);
      if (rawPath === '/_spool/account' || rawPath.startsWith('/_spool/account/')) return await this.accountApi(req, res, rawPath, q, who, account);
      const mine = account.buckets.includes(q.get('bucket'));
      const allowed = rawPath === '/_spool/status' || ((rawPath === '/_spool/object' || rawPath === '/_spool/share') && mine);
      if (!allowed) throw new S3Error('AccessDenied', 'Your keys can use your own buckets. Repairs, sweeps and publishing are run by the gateway owner.', 403);
    }
    const ro = !!this.readOnlyKeys?.has(who.accessKey);
    const isOwner = !trial && !account && !ro;
    if (rawPath === '/_spool/takedown' && req.method === 'POST') {
      if (!isOwner) throw new S3Error('AccessDenied', 'Only the gateway owner can take files down.', 403);
      return send(200, await this.takedown(q.get('bucket'), q.get('key'), q.get('reason') || ''));
    }
    if (rawPath === '/_spool/reports') {
      if (!isOwner) throw new S3Error('AccessDenied', 'Only the gateway owner can read reports.', 403);
      return send(200, { reports: this.catalog.reports.slice(-100).reverse() });
    }
    if (rawPath === '/_spool/object') {
      if (ro && this.isScopedBucket(q.get('bucket'))) throw new S3Error('NoSuchBucket', 'The specified bucket does not exist', 404);
      const b = this.needBucket(q.get('bucket'));
      const e = b.objects.get(q.get('key'));
      if (!e) throw notFoundKey(q.get('key'));
      let health = null;
      if (q.get('health') === '1' && e.ref) {
        const h = await this.backend.health(e.ref, e.objects).catch((err) => ({ error: err.code || err.message }));
        health = { servers: h.servers, objects: h.objects, error: h.error };
      }
      return send(200, {
        key: q.get('key'), bucket: q.get('bucket'), ref: e.ref, size: e.size, etag: e.etag, contentType: e.contentType, mtime: e.mtime,
        sealed: !!e.sealed, storedObjects: e.objects.length, chunks: Math.max(1, Math.ceil((e.sealed ? e.size + 16 * Math.ceil(Math.max(e.size, 1) / ((1 << 20) - 16)) : e.size) / (1 << 20))),
        shared: e.objects.filter((h) => (this.catalog.refs.get(h) || 0) > 1).length, health,
        share: e.share?.url ? { url: e.share.url, at: e.share.at, objects: e.share.objects?.length || 0 } : null,
      });
    }
    if (rawPath === '/_spool/deweb') {
      if (this.readOnlyKeys?.has(who.accessKey)) throw new S3Error('AccessDenied', 'Publishing to DeWEB needs the owner\'s keys.', 403);
      const account = this.backend.describe().account;
      if (this.backend.describe().kind !== 'taperelay' || !account || /devnode|local/i.test(this.backend.describe().network || '')) {
        return send(400, { error: 'Publishing to DeWEB needs this gateway to run on your X Layer circuit (backend taperelay).' });
      }
      this.deweb ??= new (await import('./deweb.js')).DeWeb({ account });
      try {
        const files = await this.dewebFiles(q, req);
        return send(200, await this.deweb.plan(files));
      } catch (err) {
        console.error('deweb plan failed:', err);
        return send(400, { error: err.message });
      }
    }
    if (rawPath === '/_spool/policy/plan' || rawPath === '/_spool/policy/record') {
      if (this.readOnlyKeys?.has(who.accessKey)) throw new S3Error('AccessDenied', 'Taping out the upload rule needs the owner\'s keys.', 403);
      const be = this.backend.describe();
      if (be.kind !== 'taperelay' || !be.account || /devnode|local/i.test(be.network || '')) return send(400, { error: 'The upload rule goes on X Layer, so this gateway must run on your X Layer circuit.' });
      try {
        this.verifier ??= new (await import('./verify.js')).Verifier({ account: be.account, servers: be.servers });
        const { holder } = await this.verifier.check();
        const { planTapeout, findTapedOut } = await import('./policy.js');
        if (rawPath === '/_spool/policy/plan') {
          if (this.policy.circuit && !q.has('again')) return send(409, { error: `The upload rule is already on X Layer as circuit #${this.policy.circuit.id}. There is nothing to tape out.`, current: this.policyStatus() });
          return send(200, { ...(await planTapeout({ holder })), current: this.policyStatus() });
        }
        if (req.method !== 'POST') return send(405, { error: 'Use POST.' });
        const found = q.get('tx') ? await findTapedOut(q.get('tx'), { holder }) : { circuits: q.get('circuits'), id: Number(q.get('id')) };
        await this.policy.load(found);
        if (this.policy.circuit.owner.toLowerCase() !== holder.toLowerCase()) throw new Error('That circuit is not held by the circuit holder.');
        this.catalog.policy = { circuits: found.circuits, id: found.id, tx: found.tx || null, at: Date.now() };
        this.catalog.save();
        this.note('policy', { circuit: `${found.circuits}#${found.id}` });
        return send(200, this.policyStatus());
      } catch (err) {
        return send(400, { error: err.message });
      }
    }
    if (rawPath === '/_spool/share' && req.method === 'POST') {
      const bucket = q.get('bucket'), key = q.get('key');
      const b = this.needBucket(bucket);
      const e = b.objects.get(key);
      if (!e) throw notFoundKey(key);
      if (e.share?.url) return send(200, { url: e.share.url, at: e.share.at, existing: true });
      if (typeof this.backend.putShare !== 'function') return send(400, { error: 'Share links open in TapeRelay\'s player, so they need the TapeRelay backend.' });
      await this.beginWrite();
      try {
        const r = await this.backend.putShare(this.readEntry(e, 0, e.size), { name: key.split('/').pop(), contentType: e.contentType || 'application/octet-stream' });
        const share = { url: r.url, envelope: r.envelope, at: Date.now() };
        const freed = this.catalog.attachShare(bucket, key, share, r.objects);
        if (freed?.length) this.scheduleRelease(freed);
        this.note('share', { bucket, key });
        return send(200, { url: r.url, at: share.at });
      } catch (err) {
        return send(err.code === 'too-large' || err.code === 'empty' ? 400 : 502, { error: err.message });
      } finally {
        this.endWrite();
      }
    }
    if (rawPath === '/_spool/sweep' && req.method === 'POST') {
      if (!this.keeper) return send(404, { error: 'keeper is off' });
      return send(200, await this.keeper.sweep());
    }
    if (rawPath === '/_spool/checkpoint' && req.method === 'POST') {
      if (!this.checkpoints) return send(404, { error: 'checkpoints are off' });
      return send(200, await this.checkpoints.run());
    }
    if (rawPath === '/_spool/repair' && req.method === 'POST') {
      const b = this.needBucket(q.get('bucket'));
      const e = b.objects.get(q.get('key'));
      if (!e) throw notFoundKey(q.get('key'));
      const r = e.ref ? await this.backend.repair(e.objects) : {};
      this.note('repair', { bucket: q.get('bucket'), key: q.get('key') });
      return send(200, r);
    }
    if (rawPath === '/_spool/status') {
      // Usage means a round trip to every TapeRelay server: refresh it in the background at most once a minute.
      const now = Date.now();
      if (!this.usageCache || now - this.usageCache.at > 60_000) {
        const first = !this.usageCache;
        this.usageCache ??= { at: 0, value: {} };
        this.usageCache.at = now;
        const p = this.refreshCapacity();
        if (first) await Promise.race([p, new Promise((r) => setTimeout(r, 3000))]);
      }
      const usage = this.usageCache.value;
      if (account) {
        const names = account.buckets;
        return send(200, {
          name: 'spool', version: '0.1.0', readOnly: false, uptime: Date.now() - this.started, backend: this.backend.describe(),
          catalog: { buckets: names.length, objects: names.reduce((n, b) => n + (this.catalog.bucket(b)?.objects.size || 0), 0), bytes: this.accounts.used(account), storedObjects: names.reduce((n, b) => n + [...(this.catalog.bucket(b)?.objects.values() || [])].reduce((m, e) => m + e.objects.length, 0), 0) },
          usage: {}, events: this.events.filter((e) => names.includes(e.bucket)).slice(-50),
          checkpoint: this.checkpoints ? { latest: this.checkpoints.latest(), restoredFrom: this.checkpoints.restoredFrom, error: this.checkpoints.lastError } : null,
          keeper: this.keeper ? this.keeper.last : null,
          buckets: names.map((n) => ({ name: n, policy: this.catalog.bucket(n)?.policy || 'private', objects: this.catalog.bucket(n)?.objects.size || 0 })),
          account: this.accounts.view(account, who.accessKey),
          topups: !!(this.x402 && this.settler),
        });
      }
      if (trial) {
        const b = this.catalog.bucket(trial.bucket);
        return send(200, {
          name: 'spool', version: '0.1.0', readOnly: false, uptime: Date.now() - this.started, backend: this.backend.describe(),
          catalog: { buckets: 1, objects: b?.objects.size || 0, bytes: this.catalog.bucketBytes(trial.bucket), storedObjects: [...(b?.objects.values() || [])].reduce((n, e) => n + e.objects.length, 0) },
          usage: {}, events: this.events.filter((e) => e.bucket === trial.bucket).slice(-50),
          checkpoint: this.checkpoints ? { latest: this.checkpoints.latest(), restoredFrom: this.checkpoints.restoredFrom, error: this.checkpoints.lastError } : null,
          keeper: this.keeper ? this.keeper.last : null,
          buckets: [{ name: trial.bucket, policy: 'private', objects: b?.objects.size || 0 }],
          trial: { bucket: trial.bucket, quota: trial.quota, used: this.catalog.bucketBytes(trial.bucket), expires: trial.expires },
          hosted: this.accounts ? { freeGB: Math.round(this.accounts.freeBytes / 2 ** 30) } : null,
        });
      }
      return send(200, {
        name: 'spool', version: '0.1.0', readOnly: !!this.readOnlyKeys?.has(who.accessKey), uptime: Date.now() - this.started, backend: this.backend.describe(),
        catalog: this.catalog.stats(), usage, events: (ro ? this.events.filter((e) => !this.isScopedBucket(e.bucket)) : this.events).slice(-50),
        checkpoint: this.checkpoints ? { latest: this.checkpoints.latest(), restoredFrom: this.checkpoints.restoredFrom, error: this.checkpoints.lastError } : null,
        keeper: this.keeper ? this.keeper.last : null,
        buckets: [...this.catalog.buckets.entries()].filter(([n]) => !(ro && this.isScopedBucket(n))).map(([n, b]) => ({ name: n, policy: b.policy, objects: b.objects.size, account: ro ? undefined : this.accounts?.ownerOf(n)?.id })),
        ...(isOwner ? { owner: true, capacity: this.capacity ? { left: Math.max(0, this.roomLeft()), at: this.capacity.at } : null, accounts: this.accounts ? { count: this.catalog.accounts.size, stored: [...this.catalog.accounts.values()].reduce((n, a) => n + this.accounts.used(a), 0), topups: [...this.catalog.accounts.values()].reduce((n, a) => n + a.topups.length, 0) } : null, reports: this.catalog.reports.slice(-20).reverse() } : {}),
      });
    }
    return send(404, { error: 'not found' });
  }
}
