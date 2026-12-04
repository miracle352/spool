// Requests that pass through proxies: Cloudflare rewrites Accept-Encoding, and a signed Content-Length: 0 on a DELETE
// can be dropped. Both used to fail with SignatureDoesNotMatch (rclone; aws s3 rm). The secret must still match.
import { createHmac, createHash } from 'node:crypto';
import { verifyRequest, signingKey, canonicalUri } from '../src/sigv4.js';

const secret = 'test-secret', ak = 'AKTEST';
const amz = '20261204T120000Z', date = amz.slice(0, 8), scope = `${date}/us-east-1/s3/aws4_request`;
const sign = (method, path, headers, sec = secret) => {
  const names = Object.keys(headers).sort();
  const creq = [method, canonicalUri(path), '', names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', amz, scope, createHash('sha256').update(creq).digest('hex')].join('\n');
  const sig = createHmac('sha256', signingKey(sec, date, 'us-east-1', 's3')).update(sts).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
};
const now = Date.parse('2026-12-04T12:00:00Z');
const base = { host: 'spoolhq.xyz', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amz };
let fails = 0;
const check = (name, fn, want) => { let ok; try { fn(); ok = true; } catch { ok = false; } console.log(`${ok === want ? 'ok  ' : 'FAIL'} ${name}`); if (ok !== want) fails++; };
const verify = (method, path, sent) => verifyRequest({ method, rawPath: path, rawQuery: '', headers: sent }, (k) => (k === ak ? secret : null), now);

const del = { ...base, 'content-length': '0' };
check('DELETE signed with Content-Length: 0 arrives without it', () => verify('DELETE', '/b/k.txt', { ...base, authorization: sign('DELETE', '/b/k.txt', del) }), true);
const ae = { ...base, 'accept-encoding': 'identity' };
check('GET signed with Accept-Encoding: identity arrives rewritten', () => verify('GET', '/b/k.txt', { ...base, 'accept-encoding': 'gzip, br', authorization: sign('GET', '/b/k.txt', ae) }), true);
check('a wrong secret still fails', () => verify('DELETE', '/b/k.txt', { ...base, authorization: sign('DELETE', '/b/k.txt', del, 'wrong') }), false);
check('a different signed Content-Length is not invented', () => verify('PUT', '/b/k.txt', { ...base, authorization: sign('PUT', '/b/k.txt', { ...base, 'content-length': '5' }) }), false);
process.exit(fails ? 1 : 0);
