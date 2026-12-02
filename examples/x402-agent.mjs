// An agent with no Spool keys stores a file by paying in USDT0 on X Layer (x402).
// Usage: node examples/x402-agent.mjs <endpoint> <file> [key]   (AGENT_PRIVATE_KEY=0x... to pay from a real wallet)
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { signAuthorization, addressOf } from '../src/x402.js';

const [endpoint, file, key = `agent-${Date.now()}.bin`] = process.argv.slice(2);
const pk = process.env.AGENT_PRIVATE_KEY || '0x' + randomBytes(32).toString('hex');
const me = addressOf(secp256k1.getPublicKey(Buffer.from(pk.slice(2), 'hex'), false));
const body = await readFile(file);
const url = `${endpoint.replace(/\/$/, '')}/agents/${encodeURIComponent(key)}`;

console.log(`agent wallet ${me}\n1. PUT ${url} (${body.length} bytes), no keys`);
let r = await fetch(url, { method: 'PUT', body });
const quote = await r.json();
console.log(`   <- ${r.status}`, JSON.stringify(quote.accepts?.[0] && { amount: quote.accepts[0].amount, asset: quote.accepts[0].asset, payTo: quote.accepts[0].payTo, network: quote.accepts[0].network }));
if (r.status !== 402) process.exit(1);

const req = quote.accepts[0];
const now = Math.floor(Date.now() / 1000);
const authorization = { from: me, to: req.payTo, value: req.amount, validAfter: String(now - 60), validBefore: String(now + 300), nonce: '0x' + randomBytes(32).toString('hex') };
const payment = { x402Version: 2, scheme: 'exact', network: req.network, payload: { signature: signAuthorization(pk, authorization), authorization } };
console.log(`2. signed an EIP-3009 transfer of ${Number(req.amount) / 1e6} USDT0 to ${req.payTo}; retrying with X-PAYMENT`);
r = await fetch(url, { method: 'PUT', body, headers: { 'X-PAYMENT': Buffer.from(JSON.stringify(payment)).toString('base64') } });
if (r.status === 200) {
  const pr = JSON.parse(Buffer.from(r.headers.get('x-payment-response'), 'base64').toString());
  console.log(`   <- 200 stored, etag ${r.headers.get('etag')}, payment ${JSON.stringify(pr)}`);
} else {
  console.log(`   <- ${r.status}`, (await r.json()).error);
}
