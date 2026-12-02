// Request body decoding: plain payloads and aws-chunked (signed or unsigned, with optional trailers).
// Every byte is hashed on the way through so the server can check x-amz-content-sha256, Content-MD5 and
// x-amz-checksum-* values without buffering the whole object.
import { createHash, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { chunkSignature, sha256hex, AuthError } from './sigv4.js';

export class BodyError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

const STREAMING = new Set([
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
  'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER',
  'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
]);

export function isStreaming(payloadHash) { return STREAMING.has(payloadHash); }

/**
 * Wraps the incoming request in an async iterable of decoded Buffers.
 * After iteration, `result()` returns { size, md5, sha256, crc32, trailers }.
 */
export function decodeBody(req, auth) {
  const headers = req.headers;
  const payloadHash = auth?.payloadHash ?? 'UNSIGNED-PAYLOAD';
  const md5 = createHash('md5');
  const sha = createHash('sha256');
  let crc = 0;
  let size = 0;
  const trailers = {};
  const feed = (buf) => { md5.update(buf); sha.update(buf); crc = crc32(buf, crc); size += buf.length; };

  async function* plain() {
    for await (const chunk of req) { feed(chunk); yield chunk; }
  }

  async function* chunked() {
    const signed = payloadHash.startsWith('STREAMING-AWS4-HMAC-SHA256-PAYLOAD');
    let prevSig = auth?.chunkContext?.seedSignature;
    let buf = Buffer.alloc(0);
    let state = 'header';
    let need = 0, chunkSig = null, chunkHash = null;
    const it = req[Symbol.asyncIterator]();
    const more = async () => {
      const { value, done } = await it.next();
      if (done) return false;
      buf = buf.length ? Buffer.concat([buf, value]) : value;
      return true;
    };
    for (;;) {
      if (state === 'header') {
        let idx;
        while ((idx = buf.indexOf('\r\n')) < 0) if (!(await more())) throw new BodyError('IncompleteBody', 'aws-chunked body ended early');
        const line = buf.subarray(0, idx).toString('latin1');
        buf = buf.subarray(idx + 2);
        const [hex, ...exts] = line.split(';');
        need = parseInt(hex, 16);
        if (!Number.isFinite(need) || need < 0) throw new BodyError('InvalidRequest', 'Bad aws-chunked chunk header');
        chunkSig = null;
        for (const e of exts) { const [k, v] = e.split('='); if (k === 'chunk-signature') chunkSig = v; }
        if (signed && !chunkSig) throw new AuthError('SignatureDoesNotMatch', 'Missing chunk signature');
        chunkHash = createHash('sha256');
        state = need === 0 ? 'final' : 'data';
      }
      if (state === 'data') {
        while (need > 0) {
          if (!buf.length && !(await more())) throw new BodyError('IncompleteBody', 'aws-chunked body ended early');
          const take = buf.subarray(0, Math.min(need, buf.length));
          buf = buf.subarray(take.length);
          need -= take.length;
          chunkHash.update(take);
          feed(take);
          yield take;
        }
        while (buf.length < 2) if (!(await more())) throw new BodyError('IncompleteBody', 'aws-chunked body ended early');
        buf = buf.subarray(2); // CRLF after data
        if (signed) {
          const expect = chunkSignature(auth.chunkContext, prevSig, chunkHash.digest('hex'));
          if (expect !== chunkSig) throw new AuthError('SignatureDoesNotMatch', 'Chunk signature mismatch');
          prevSig = chunkSig;
        }
        state = 'header';
        continue;
      }
      if (state === 'final') {
        if (signed) {
          const expect = chunkSignature(auth.chunkContext, prevSig, chunkHash.digest('hex'));
          if (expect !== chunkSig) throw new AuthError('SignatureDoesNotMatch', 'Final chunk signature mismatch');
        }
        // Trailers (if any) until an empty line or end of stream.
        for (;;) {
          let idx;
          while ((idx = buf.indexOf('\r\n')) < 0) {
            if (!(await more())) { idx = -1; break; }
          }
          if (idx < 0) {
            const rest = buf.toString('latin1').trim();
            if (rest) addTrailer(rest);
            break;
          }
          const line = buf.subarray(0, idx).toString('latin1');
          buf = buf.subarray(idx + 2);
          if (!line) break;
          addTrailer(line);
        }
        // Drain anything left.
        while (await more()) { /* ignore */ }
        return;
      }
    }
  }

  function addTrailer(line) {
    const i = line.indexOf(':');
    if (i > 0) trailers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }

  const iterable = isStreaming(payloadHash) ? chunked() : plain();
  return {
    [Symbol.asyncIterator]() { return iterable; },
    result() {
      const md5buf = md5.digest();
      const shaHex = sha.digest('hex');
      const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc >>> 0);
      return { size, md5: md5buf, md5hex: md5buf.toString('hex'), sha256: shaHex, crc32: crcBuf.toString('base64'), trailers };
    },
  };
}

/** Check digests the client asked us to verify. Call after the body has been fully consumed. */
export function checkDigests(res, req, payloadHash) {
  const h = req.headers;
  const declared = h['x-amz-decoded-content-length'];
  if (declared !== undefined && Number(declared) !== res.size) throw new BodyError('IncompleteBody', 'Decoded length does not match x-amz-decoded-content-length');
  if (/^[0-9a-f]{64}$/.test(payloadHash) && payloadHash !== res.sha256) throw new BodyError('XAmzContentSHA256Mismatch', 'The provided x-amz-content-sha256 does not match what was computed');
  if (h['content-md5']) {
    const want = Buffer.from(h['content-md5'], 'base64');
    if (want.length !== 16 || !timingSafeEqual(want, res.md5)) throw new BodyError('BadDigest', 'The Content-MD5 you specified did not match what we received');
  }
  const crcWant = h['x-amz-checksum-crc32'] || res.trailers['x-amz-checksum-crc32'];
  if (crcWant && crcWant !== res.crc32) throw new BodyError('BadDigest', 'The CRC32 you specified did not match the calculated checksum');
  const shaWant = h['x-amz-checksum-sha256'] || res.trailers['x-amz-checksum-sha256'];
  if (shaWant && shaWant !== Buffer.from(res.sha256, 'hex').toString('base64')) throw new BodyError('BadDigest', 'The SHA256 you specified did not match the calculated checksum');
}

export async function readSmallBody(req, auth, limit = 1 << 20) {
  const body = decodeBody(req, auth);
  const parts = [];
  let n = 0;
  for await (const c of body) { n += c.length; if (n > limit) throw new BodyError('MaxMessageLengthExceeded', 'Request body too large'); parts.push(c); }
  const r = body.result();
  checkDigests(r, req, auth?.payloadHash ?? 'UNSIGNED-PAYLOAD');
  return Buffer.concat(parts);
}

export { sha256hex };
