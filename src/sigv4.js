// AWS Signature Version 4 verification for S3 requests (header auth, presigned URLs, aws-chunked payload signatures).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Sub-resources that are part of the SigV2 canonical resource.
const V2_SUBRESOURCES = new Set(['acl', 'cors', 'delete', 'lifecycle', 'location', 'logging', 'notification', 'partNumber',
  'policy', 'requestPayment', 'response-cache-control', 'response-content-disposition', 'response-content-encoding',
  'response-content-language', 'response-content-type', 'response-expires', 'restore', 'tagging', 'torrent', 'uploadId',
  'uploads', 'versionId', 'versioning', 'versions', 'website', 'encryption', 'object-lock', 'replication']);

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAX_SKEW_SECONDS = 15 * 60;
const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;

export class AuthError extends Error {
  constructor(code, message, status = 403) { super(message); this.code = code; this.status = status; }
}

export const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as AWS expects (everything except unreserved characters). */
export function awsEncode(str, keepSlash = false) {
  let out = '';
  for (const byte of Buffer.from(str, 'utf8')) {
    const c = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === '/')) out += c;
    else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function canonicalUri(rawPath) {
  // S3 signs the path URI-encoded exactly once per segment.
  return rawPath.split('/').map((seg) => awsEncode(safeDecode(seg))).join('/') || '/';
}

export function parseRawQuery(rawQuery) {
  const pairs = [];
  if (!rawQuery) return pairs;
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    pairs.push([safeDecode(k), safeDecode(v)]);
  }
  return pairs;
}

export function canonicalQuery(pairs, exclude = new Set()) {
  return pairs
    .filter(([k]) => !exclude.has(k))
    .map(([k, v]) => [awsEncode(k), awsEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function canonicalHeaders(headers, signed) {
  return signed.map((name) => {
    let v = headers[name];
    if (Array.isArray(v)) v = v.join(',');
    // A signed Content-Length: 0 on a request with no body (the AWS CLI's DELETE) can be dropped by proxies on the way.
    if (v === undefined && name === 'content-length' && headers['transfer-encoding'] === undefined) v = '0';
    if (v === undefined) throw new AuthError('SignatureDoesNotMatch', `Signed header ${name} is missing`);
    return `${name}:${String(v).trim().replace(/\s+/g, ' ')}\n`;
  }).join('');
}

export function signingKey(secret, date, region, service) {
  const kDate = hmac('AWS4' + secret, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function parseAmzDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s || '');
  if (!m) throw new AuthError('AccessDenied', 'Invalid X-Amz-Date');
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

function parseCredential(cred) {
  const parts = (cred || '').split('/');
  if (parts.length !== 5 || parts[4] !== 'aws4_request') throw new AuthError('AuthorizationHeaderMalformed', 'Malformed credential scope');
  const [accessKey, date, region, service] = parts;
  return { accessKey, date, region, service, scope: parts.slice(1).join('/') };
}

function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * Verify a request. `lookupSecret(accessKey)` returns the secret or null.
 * Returns { accessKey, payloadHash, presigned, chunkContext? } on success, throws AuthError otherwise.
 */
export function verifyRequest({ method, rawPath, rawQuery, headers, bucketPrefix = '' }, lookupSecret, now = Date.now()) {
  const pairs = parseRawQuery(rawQuery);
  const q = Object.fromEntries(pairs);
  const auth = headers['authorization'];

  // Legacy Signature Version 2 (still used by boto3's default presigned URLs and older tools).
  if (q['AWSAccessKeyId'] || (auth && auth.startsWith('AWS '))) {
    return verifyV2({ method, rawPath, pairs, q, headers, auth, bucketPrefix }, lookupSecret, now);
  }

  if (q['X-Amz-Algorithm']) {
    if (q['X-Amz-Algorithm'] !== 'AWS4-HMAC-SHA256') throw new AuthError('AccessDenied', 'Unsupported algorithm');
    const cred = parseCredential(q['X-Amz-Credential']);
    const secret = lookupSecret(cred.accessKey);
    if (!secret) throw new AuthError('InvalidAccessKeyId', 'The access key does not exist');
    const amzDate = q['X-Amz-Date'];
    const t = parseAmzDate(amzDate);
    const expires = parseInt(q['X-Amz-Expires'] || '0', 10);
    if (!(expires > 0 && expires <= MAX_PRESIGN_SECONDS)) throw new AuthError('AuthorizationQueryParametersError', 'Invalid X-Amz-Expires');
    if (now > t + expires * 1000) throw new AuthError('AccessDenied', 'Request has expired');
    if (t - now > MAX_SKEW_SECONDS * 1000) throw new AuthError('RequestTimeTooSkewed', 'Request date is in the future');
    const signed = (q['X-Amz-SignedHeaders'] || '').split(';').filter(Boolean);
    const payloadHash = headers['x-amz-content-sha256'] && signed.includes('x-amz-content-sha256') ? headers['x-amz-content-sha256'] : 'UNSIGNED-PAYLOAD';
    const creq = [method, canonicalUri(rawPath), canonicalQuery(pairs, new Set(['X-Amz-Signature'])),
      canonicalHeaders(headers, signed), signed.join(';'), payloadHash].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amzDate, cred.scope, sha256hex(creq)].join('\n');
    const key = signingKey(secret, cred.date, cred.region, cred.service);
    const expected = createHmac('sha256', key).update(sts).digest('hex');
    if (!sameHex(expected, q['X-Amz-Signature'])) throw new AuthError('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided');
    return { accessKey: cred.accessKey, payloadHash, presigned: true };
  }

  if (!auth) throw new AuthError('AccessDenied', 'Anonymous access is not allowed');
  const m = /^AWS4-HMAC-SHA256\s+(.*)$/.exec(auth);
  if (!m) throw new AuthError('AuthorizationHeaderMalformed', 'Only AWS4-HMAC-SHA256 is supported');
  const fields = Object.fromEntries(m[1].split(/,\s*/).map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const cred = parseCredential(fields.Credential);
  const secret = lookupSecret(cred.accessKey);
  if (!secret) throw new AuthError('InvalidAccessKeyId', 'The access key does not exist');
  const amzDate = headers['x-amz-date'] || '';
  const t = amzDate ? parseAmzDate(amzDate) : Date.parse(headers['date'] || '');
  if (!Number.isFinite(t) || Math.abs(now - t) > MAX_SKEW_SECONDS * 1000) throw new AuthError('RequestTimeTooSkewed', 'The difference between the request time and the server time is too large');
  const signed = (fields.SignedHeaders || '').split(';').filter(Boolean);
  if (!signed.includes('host')) throw new AuthError('AuthorizationHeaderMalformed', 'host must be signed');
  const payloadHash = headers['x-amz-content-sha256'] || 'UNSIGNED-PAYLOAD';
  const key = signingKey(secret, cred.date, cred.region, cred.service);
  const sigFor = (h) => {
    const creq = [method, canonicalUri(rawPath), canonicalQuery(pairs), canonicalHeaders(h, signed), signed.join(';'), payloadHash].join('\n');
    return createHmac('sha256', key).update(['AWS4-HMAC-SHA256', amzDate, cred.scope, sha256hex(creq)].join('\n')).digest('hex');
  };
  // Some clients (the Go SDK v2 that rclone uses) sign Accept-Encoding: identity, and proxies such as Cloudflare
  // rewrite that header on the way in. Try the value the client most likely sent; the secret still has to match.
  const ok = sameHex(sigFor(headers), fields.Signature)
    || (signed.includes('accept-encoding') && sameHex(sigFor({ ...headers, 'accept-encoding': 'identity' }), fields.Signature));
  if (!ok) throw new AuthError('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided');
  return {
    accessKey: cred.accessKey, payloadHash, presigned: false,
    chunkContext: { key, amzDate, scope: cred.scope, seedSignature: fields.Signature },
  };
}

/** Signature for one aws-chunked chunk (STREAMING-AWS4-HMAC-SHA256-PAYLOAD). */
export function chunkSignature(ctx, prevSignature, chunkHashHex) {
  const sts = ['AWS4-HMAC-SHA256-PAYLOAD', ctx.amzDate, ctx.scope, prevSignature, EMPTY_SHA256, chunkHashHex].join('\n');
  return createHmac('sha256', ctx.key).update(sts).digest('hex');
}

export { sameHex };

function verifyV2({ method, rawPath, pairs, q, headers, auth, bucketPrefix }, lookupSecret, now) {
  let accessKey, signature, dateOrExpires;
  const presigned = !!q['AWSAccessKeyId'];
  if (presigned) {
    accessKey = q['AWSAccessKeyId'];
    signature = q['Signature'];
    dateOrExpires = q['Expires'];
    if (!/^\d+$/.test(dateOrExpires || '') || now > Number(dateOrExpires) * 1000) throw new AuthError('AccessDenied', 'Request has expired');
  } else {
    const m = /^AWS ([^:]+):(.+)$/.exec(auth);
    if (!m) throw new AuthError('AuthorizationHeaderMalformed', 'Malformed AWS authorization header');
    [, accessKey, signature] = m;
    const t = Date.parse(headers['x-amz-date'] || headers['date'] || '');
    if (!Number.isFinite(t) || Math.abs(now - t) > MAX_SKEW_SECONDS * 1000) throw new AuthError('RequestTimeTooSkewed', 'The difference between the request time and the server time is too large');
    dateOrExpires = headers['x-amz-date'] ? '' : headers['date'];
  }
  const secret = lookupSecret(accessKey);
  if (!secret) throw new AuthError('InvalidAccessKeyId', 'The access key does not exist');
  const amz = Object.keys(headers).filter((h) => h.startsWith('x-amz-')).sort()
    .map((h) => `${h}:${(Array.isArray(headers[h]) ? headers[h].join(',') : String(headers[h])).trim().replace(/\s+/g, ' ')}\n`).join('');
  const sub = pairs.filter(([k]) => V2_SUBRESOURCES.has(k)).sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join('&');
  const resource = bucketPrefix + rawPath + (sub ? '?' + sub : '');
  const sts = [method, headers['content-md5'] || '', headers['content-type'] || '', dateOrExpires || ''].join('\n') + '\n' + amz + resource;
  const expected = createHmac('sha1', secret).update(sts).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(signature || '');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new AuthError('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided');
  return { accessKey, payloadHash: 'UNSIGNED-PAYLOAD', presigned, v2: true };
}
