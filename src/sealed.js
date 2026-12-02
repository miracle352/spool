// Client-side encryption for private buckets.
// TapeRelay public files can be read by anyone who knows their hash, while S3 users expect buckets to be private.
// Spool encrypts each object before it leaves the gateway: AES-256-GCM in segments of 1 MiB - 16 bytes, so every
// ciphertext segment (data + tag) is exactly one 1 MiB TapeRelay chunk and byte-range reads stay cheap.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const SEG_PLAIN = (1 << 20) - 16;
export const SEG_CIPHER = 1 << 20;
const TAG = 16;

function objectKey(master, salt) {
  return Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('spool/object/v1'), 32));
}

function nonce(prefix, index) {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0, 0, 8);
  n.writeUInt32BE(index, 8);
  return n;
}

function aad(index, last) {
  const a = Buffer.alloc(5);
  a.writeUInt32BE(index, 0);
  a[4] = last ? 1 : 0;
  return a;
}

export function cipherSize(plainSize) {
  const segs = Math.max(1, Math.ceil(plainSize / SEG_PLAIN));
  return plainSize + segs * TAG;
}

/** Encrypt an async iterable of plaintext Buffers. Returns { stream, meta } where meta is stored in the index. */
export function seal(master, source) {
  const salt = randomBytes(16);
  const prefix = randomBytes(8);
  const key = objectKey(master, salt);
  const meta = { alg: 'aes-256-gcm/seg1m', salt: salt.toString('base64'), prefix: prefix.toString('base64') };

  async function* stream() {
    let index = 0;
    let buf = Buffer.alloc(0);
    let any = false;
    const enc = (plain, last) => {
      const c = createCipheriv('aes-256-gcm', key, nonce(prefix, index));
      c.setAAD(aad(index, last));
      const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
      index++;
      return out;
    };
    for await (const chunk of source) {
      any = true;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      // Keep at least one byte back so we always know which segment is the last one.
      while (buf.length > SEG_PLAIN) {
        yield enc(buf.subarray(0, SEG_PLAIN), false);
        buf = buf.subarray(SEG_PLAIN);
      }
    }
    if (buf.length || !any || index === 0) yield enc(buf, true);
  }
  return { stream: stream(), meta };
}

/** Map a plaintext byte range to the ciphertext range that must be fetched. */
export function cipherRange(plainSize, start, end) {
  const first = Math.floor(start / SEG_PLAIN);
  const last = Math.floor((Math.max(end, start + 1) - 1) / SEG_PLAIN);
  return { first, last, cStart: first * SEG_CIPHER, cEnd: Math.min((last + 1) * SEG_CIPHER, cipherSize(plainSize)) };
}

/** Decrypt the ciphertext segments [first..last] streamed from the backend and yield plaintext [start, end). */
export async function* unseal(master, meta, plainSize, cipherStream, start, end) {
  const key = objectKey(master, Buffer.from(meta.salt, 'base64'));
  const prefix = Buffer.from(meta.prefix, 'base64');
  const lastIndex = Math.max(0, Math.ceil(plainSize / SEG_PLAIN) - 1);
  const { first, last } = cipherRange(plainSize, start, end);
  let index = first;
  let buf = Buffer.alloc(0);
  const segLen = (i) => (i === lastIndex ? cipherSize(plainSize) - i * SEG_CIPHER : SEG_CIPHER);
  const dec = (seg, i) => {
    const d = createDecipheriv('aes-256-gcm', key, nonce(prefix, i));
    d.setAAD(aad(i, i === lastIndex));
    d.setAuthTag(seg.subarray(seg.length - TAG));
    return Buffer.concat([d.update(seg.subarray(0, seg.length - TAG)), d.final()]);
  };
  const emit = function* (plain, i) {
    const base = i * SEG_PLAIN;
    const s = Math.max(0, start - base);
    const e = Math.min(plain.length, end - base);
    if (e > s) yield plain.subarray(s, e);
  };
  for await (const chunk of cipherStream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (index <= last && buf.length >= segLen(index)) {
      const n = segLen(index);
      yield* emit(dec(buf.subarray(0, n), index), index);
      buf = buf.subarray(n);
      index++;
    }
  }
  if (index <= last) throw Object.assign(new Error('ciphertext ended early'), { code: 'corrupt' });
}
