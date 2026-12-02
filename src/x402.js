// x402 on X Layer: an AI agent with no Spool keys can still store a file by paying for it in USDT0.
//
//   PUT /agents/<key>                         -> 402 Payment Required + a payment requirement (USDT0 on X Layer)
//   PUT /agents/<key>  X-PAYMENT: <signed EIP-3009 transferWithAuthorization>  -> 200, file stored
//
// Spool checks the payment itself: the EIP-712 signature (USD₮0 domain on chain 196), the amount and payee, the time
// window, and on chain that the nonce is unused and the payer holds enough USDT0. Settlement goes through OKX's x402
// facilitator when OKX API credentials are configured; otherwise verified payments are recorded for later settlement.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createHmac } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

export const USDT0 = '0x779ded0c9e1022225f8e0630b35a9b54be713736';
const CHAIN_ID = 196;
const NETWORK = 'eip155:196';
const RPC = process.env.XLAYER_RPC || 'https://rpc.xlayer.tech';
const DOMAIN = { name: 'USD₮0', version: '1' };

const enc = new TextEncoder();
const k = (b) => keccak_256(typeof b === 'string' ? enc.encode(b) : b);
const hex = (b) => Buffer.from(b).toString('hex');
const word = (bigint) => Buffer.from(BigInt(bigint).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => Buffer.concat([Buffer.alloc(12), Buffer.from(a.slice(2).toLowerCase(), 'hex')]);
const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

const DOMAIN_TYPEHASH = k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
export const TWA_TYPEHASH = k('TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)');
const DOMAIN_SEPARATOR = k(Buffer.concat([DOMAIN_TYPEHASH, k(DOMAIN.name), k(DOMAIN.version), word(CHAIN_ID), addrWord(USDT0)]));

export function authorizationDigest(a) {
  const struct = k(Buffer.concat([TWA_TYPEHASH, addrWord(a.from), addrWord(a.to), word(a.value), word(a.validAfter), word(a.validBefore), Buffer.from(a.nonce.slice(2), 'hex')]));
  return k(Buffer.concat([Buffer.from([0x19, 0x01]), DOMAIN_SEPARATOR, struct]));
}

export function addressOf(publicKeyUncompressed) {
  return '0x' + hex(k(publicKeyUncompressed.slice(1)).slice(12));
}

export function recoverSigner(digest, sigHex) {
  const sig = Buffer.from(sigHex.replace(/^0x/, ''), 'hex');
  if (sig.length !== 65) throw new Error('bad signature length');
  let v = sig[64];
  if (v >= 27) v -= 27;
  const s = secp256k1.Signature.fromBytes(sig.subarray(0, 64), 'compact').addRecoveryBit(v);
  return addressOf(s.recoverPublicKey(digest).toBytes(false));
}

/** For agents and tests: sign an authorization with a raw private key (hex). */
export function signAuthorization(privateKeyHex, a) {
  const sig = secp256k1.sign(authorizationDigest(a), Buffer.from(privateKeyHex.replace(/^0x/, ''), 'hex'), { prehash: false, format: 'recovered' });
  // noble 2.x 'recovered' format is [recovery, r, s]; Ethereum wants r || s || v.
  const out = Buffer.concat([Buffer.from(sig.subarray(1, 65)), Buffer.from([sig[0] + 27])]);
  return '0x' + hex(out);
}

async function ethCall(data) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: USDT0, data }, 'latest'] }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return BigInt(j.result);
}
const SEL_BALANCE = '0x70a08231';
const SEL_AUTH_STATE = '0x' + hex(k('authorizationState(address,bytes32)').slice(0, 4));

export class X402 {
  /**
   * opts: { payTo, bucket, perMiB (USDT, string), min (USDT, string), dataDir, offline, okx: { key, secret, passphrase } }
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.perMiBAtomic = BigInt(Math.round(Number(opts.perMiB) * 1e6));
    this.minAtomic = BigInt(Math.round(Number(opts.min) * 1e6));
    this.receipts = join(opts.dataDir, 'x402-receipts.jsonl');
    this.seen = new Set();
  }

  static fromEnv(dataDir) {
    const payTo = process.env.SPOOL_X402_PAYTO;
    if (!isAddr(payTo || '')) return null;
    const okx = process.env.OKX_API_KEY && process.env.OKX_API_SECRET && process.env.OKX_API_PASSPHRASE
      ? { key: process.env.OKX_API_KEY, secret: process.env.OKX_API_SECRET, passphrase: process.env.OKX_API_PASSPHRASE } : null;
    return new X402({
      payTo: payTo.toLowerCase(), bucket: process.env.SPOOL_X402_BUCKET || 'agents',
      perMiB: process.env.SPOOL_X402_USDT_PER_MIB || '0.01', min: process.env.SPOOL_X402_MIN_USDT || '0.001',
      dataDir, offline: process.env.SPOOL_X402_OFFLINE === '1', okx,
    });
  }

  price(bytes) {
    const p = (BigInt(bytes) * this.perMiBAtomic + BigInt(1 << 20) - 1n) / BigInt(1 << 20);
    return p < this.minAtomic ? this.minAtomic : p;
  }

  requirement(resource, bytes) {
    return {
      scheme: 'exact', network: NETWORK, amount: this.price(bytes).toString(), maxAmountRequired: this.price(bytes).toString(),
      asset: USDT0, payTo: this.payTo, resource, mimeType: 'application/octet-stream', maxTimeoutSeconds: 300,
      description: `Store ${bytes} bytes on TapeRelay (X Layer) through Spool`, extra: { name: DOMAIN.name, version: DOMAIN.version },
    };
  }

  challenge(resource, bytes, error = 'X-PAYMENT header is required') {
    return { x402Version: 2, error, accepts: [this.requirement(resource, bytes)] };
  }

  /** Throws { message } on a bad payment; returns { payer, value, nonce, payload } when it checks out. */
  async verify(header, requirement) {
    let p;
    try { p = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { throw new Error('X-PAYMENT is not base64 JSON'); }
    const payload = p.payload || {};
    const a = payload.authorization || {};
    if ((p.network || p.accepted?.network) && (p.network || p.accepted?.network) !== NETWORK) throw new Error('payment must be on X Layer (eip155:196)');
    if (!isAddr(a.from) || !isAddr(a.to) || !/^0x[0-9a-fA-F]{64}$/.test(a.nonce || '')) throw new Error('malformed authorization');
    if (a.to.toLowerCase() !== this.payTo) throw new Error('payment is not addressed to this gateway');
    if (BigInt(a.value) < BigInt(requirement.amount)) throw new Error(`payment too small: need ${requirement.amount} (USDT0, 6 decimals)`);
    const now = Math.floor(Date.now() / 1000);
    if (now < Number(a.validAfter) || now >= Number(a.validBefore)) throw new Error('authorization is not valid at this time');
    const key = `${a.from.toLowerCase()}:${a.nonce.toLowerCase()}`;
    if (this.seen.has(key)) throw new Error('this authorization was already used');
    const signer = recoverSigner(authorizationDigest(a), payload.signature || '');
    if (signer.toLowerCase() !== a.from.toLowerCase()) throw new Error('signature does not match the payer');
    if (!this.offline) {
      const used = await ethCall(SEL_AUTH_STATE + addrWord(a.from).toString('hex') + a.nonce.slice(2));
      if (used !== 0n) throw new Error('authorization nonce already used on chain');
      const bal = await ethCall(SEL_BALANCE + addrWord(a.from).toString('hex'));
      if (bal < BigInt(a.value)) throw new Error('payer does not hold enough USDT0 on X Layer');
    }
    this.seen.add(key);
    return { payer: a.from.toLowerCase(), value: a.value, nonce: a.nonce, payload: p };
  }

  /** Settle through OKX's x402 facilitator if credentials are set. Returns { settled, transaction?, error? }. */
  async settle(payment, requirement) {
    if (!this.okx) return { settled: false, note: 'verified; settlement pending (no facilitator credentials configured)' };
    const path = '/api/v6/pay/x402/settle';
    const body = JSON.stringify({ x402Version: 2, paymentPayload: payment.payload, paymentRequirements: requirement });
    const ts = new Date().toISOString();
    const sign = createHmac('sha256', this.okx.secret).update(ts + 'POST' + path + body).digest('base64');
    try {
      const r = await fetch('https://web3.okx.com' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'OK-ACCESS-KEY': this.okx.key, 'OK-ACCESS-SIGN': sign, 'OK-ACCESS-TIMESTAMP': ts, 'OK-ACCESS-PASSPHRASE': this.okx.passphrase }, body });
      const j = await r.json().catch(() => ({}));
      const d = Array.isArray(j.data) ? j.data[0] : j.data || j;
      return { settled: !!(d?.success ?? r.ok), transaction: d?.transaction || d?.txHash || null, raw: j.code !== undefined ? { code: j.code, msg: j.msg } : undefined };
    } catch (e) {
      return { settled: false, error: e.message };
    }
  }

  async record(entry) {
    await appendFile(this.receipts, JSON.stringify({ at: Date.now(), ...entry }) + '\n').catch(() => {});
  }
}
