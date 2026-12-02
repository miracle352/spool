// A small S3 client (SigV4, UNSIGNED-PAYLOAD) used by the MCP server and the x402 demo. It talks to Spool exactly
// like any other S3 tool does.
import { createHash, createHmac } from 'node:crypto';
import { awsEncode, signingKey } from './sigv4.js';

const hex = (b) => createHash('sha256').update(b).digest('hex');

export class S3Client {
  constructor({ endpoint, accessKey, secretKey, region = 'us-east-1' }) {
    this.endpoint = endpoint.replace(/\/+$/, '');
    Object.assign(this, { accessKey, secretKey, region });
    this.host = new URL(this.endpoint).host;
  }

  path(bucket, key) {
    return '/' + [bucket, ...(key ? key.split('/') : [])].filter((x, i) => (i === 0 ? !!x : true)).map((s) => awsEncode(s)).join('/');
  }

  query(q) {
    return Object.keys(q).sort().map((k) => `${awsEncode(k)}=${awsEncode(String(q[k]))}`).join('&');
  }

  sign(method, path, query, extra = {}) {
    const amz = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const date = amz.slice(0, 8);
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const headers = { host: this.host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amz, ...extra };
    const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const creq = [method, path, query, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amz, scope, hex(creq)].join('\n');
    const sig = createHmac('sha256', signingKey(this.secretKey, date, this.region, 's3')).update(sts).digest('hex');
    delete headers.host;
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
    return headers;
  }

  async request(method, bucket, key, { query = {}, body, headers = {} } = {}) {
    const path = this.path(bucket, key);
    const qs = this.query(query);
    const res = await fetch(`${this.endpoint}${path}${qs ? '?' + qs : ''}`, { method, headers: this.sign(method, path, qs, headers), body });
    if (!res.ok && res.status !== 304) {
      const text = await res.text();
      const msg = /<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1] || `${res.status} ${res.statusText}`;
      throw Object.assign(new Error(msg), { status: res.status, code: /<Code>(.*?)<\/Code>/.exec(text)?.[1] });
    }
    return res;
  }

  presign(bucket, key, expires = 3600) {
    const amz = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const date = amz.slice(0, 8);
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const path = this.path(bucket, key);
    const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${this.accessKey}/${scope}`, 'X-Amz-Date': amz, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host' };
    const qs = this.query(q);
    const creq = ['GET', path, qs, `host:${this.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amz, scope, hex(creq)].join('\n');
    const sig = createHmac('sha256', signingKey(this.secretKey, date, this.region, 's3')).update(sts).digest('hex');
    return `${this.endpoint}${path}?${qs}&X-Amz-Signature=${sig}`;
  }
}

const tags = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export async function listBuckets(c) {
  const xml = await (await c.request('GET', '', '')).text();
  return tags(xml, 'Bucket').map((b) => ({ name: unesc(tags(b, 'Name')[0]), created: tags(b, 'CreationDate')[0] }));
}

export async function listObjects(c, bucket, prefix = '', max = 200) {
  const xml = await (await c.request('GET', bucket, '', { query: { 'list-type': '2', prefix, delimiter: '/', 'max-keys': String(max) } })).text();
  return {
    folders: tags(xml, 'CommonPrefixes').map((p) => unesc(tags(p, 'Prefix')[0])),
    files: tags(xml, 'Contents').map((o) => ({ key: unesc(tags(o, 'Key')[0]), size: Number(tags(o, 'Size')[0]), modified: tags(o, 'LastModified')[0] })),
    truncated: tags(xml, 'IsTruncated')[0] === 'true',
  };
}
