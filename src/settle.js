// Collecting x402 payments on X Layer without a facilitator.
//
// An agent pays by signing an EIP-3009 transferWithAuthorization for USD₮0. Anyone may submit that signed
// authorization to the USD₮0 contract; the tokens go straight from the payer to the payee written in it. Spool submits
// it from a small "settler" wallet that only pays the gas (a fraction of a cent of OKB on X Layer), so the settler
// never holds anyone's USD₮0 and the payee's key never touches the server. Set SPOOL_SETTLER_KEY to its private key.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { randomBytes } from 'node:crypto';

const CHAIN_ID = 196n;
const enc = new TextEncoder();
const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => Buffer.from(String(s).replace(/^0x/, ''), 'hex');
const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => Buffer.concat([Buffer.alloc(12), unhex(a)]);

// ---------- RLP and legacy (EIP-155) transactions ----------
const intBytes = (n) => { n = BigInt(n); if (n === 0n) return Buffer.alloc(0); let h = n.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };
const lenPrefix = (len, short) => {
  if (len < 56) return Buffer.from([short + len]);
  const l = intBytes(len);
  return Buffer.concat([Buffer.from([short + 55 + l.length]), l]);
};
export function rlp(x) {
  if (Array.isArray(x)) { const body = Buffer.concat(x.map(rlp)); return Buffer.concat([lenPrefix(body.length, 0xc0), body]); }
  const b = Buffer.isBuffer(x) ? x : intBytes(x);
  if (b.length === 1 && b[0] < 0x80) return b;
  return Buffer.concat([lenPrefix(b.length, 0x80), b]);
}
const stripZeros = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); };

export function addressOfKey(privHex) {
  const pub = secp256k1.getPublicKey(unhex(privHex), false);
  return '0x' + hex(keccak_256(pub.slice(1)).slice(12));
}

/** Sign a legacy transaction for X Layer (chain 196). Returns { raw, hash }. */
export function signTx(privHex, { nonce, gasPrice, gas, to, value = 0n, data, chainId = CHAIN_ID }) {
  const fields = [intBytes(nonce), intBytes(gasPrice), intBytes(gas), unhex(to), intBytes(value), unhex(data)];
  const digest = keccak_256(rlp([...fields, intBytes(chainId), Buffer.alloc(0), Buffer.alloc(0)]));
  const sig = secp256k1.sign(digest, unhex(privHex), { prehash: false, format: 'recovered' }); // [rec, r(32), s(32)]
  const v = BigInt(sig[0]) + BigInt(chainId) * 2n + 35n;
  const raw = rlp([...fields, intBytes(v), stripZeros(Buffer.from(sig.subarray(1, 33))), stripZeros(Buffer.from(sig.subarray(33, 65)))]);
  return { raw: '0x' + hex(raw), hash: '0x' + hex(keccak_256(raw)) };
}

const SEL_TWA = '0x' + hex(keccak_256(enc.encode('transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)')).slice(0, 4));

/** Calldata that submits a signed authorization to USD₮0. */
export function transferWithAuthorizationData(a, signature) {
  const sig = unhex(signature);
  if (sig.length !== 65) throw new Error('bad signature length');
  let v = sig[64]; if (v < 27) v += 27;
  return SEL_TWA + Buffer.concat([addrWord(a.from), addrWord(a.to), word(a.value), word(a.validAfter), word(a.validBefore), unhex(a.nonce), word(v), sig.subarray(0, 32), sig.subarray(32, 64)]).toString('hex');
}

export class Settler {
  constructor({ key, token, rpc = process.env.XLAYER_RPC || 'https://rpc.xlayer.tech', log = () => {} }) {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key || '')) throw new Error('SPOOL_SETTLER_KEY must be a 32-byte hex private key');
    this.key = key; this.token = token; this.rpc = rpc; this.log = log;
    this.address = addressOfKey(key);
    this.queue = Promise.resolve();
    this.stats = { settled: 0, failed: 0, gasSpentWei: 0n, last: null };
  }

  static fromEnv(token, log) {
    const key = process.env.SPOOL_SETTLER_KEY;
    return key ? new Settler({ key, token, log }) : null;
  }

  async call(method, params) {
    const r = await fetch(this.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomBytes(4).readUInt32BE(), method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    return j.result;
  }

  /**
   * Older records didn't keep the payer. Look those up on X Layer and drop any where the payer paid itself
   * (the wallet being paid), which moves nothing. Runs once at startup; returns how many were dropped.
   */
  async reconcile(payments) {
    if (!payments?.last?.length || payments.last.length !== payments.collected) return 0;
    const keep = [];
    for (const p of payments.last) {
      if (!p.payer) {
        const rc = await this.call('eth_getTransactionReceipt', [p.transaction]).catch(() => null);
        const log = rc?.logs?.find((l) => l.topics?.[0]?.startsWith('0xddf252ad'));
        if (log) {
          p.payer = '0x' + log.topics[1].slice(26);
          if (p.payer === '0x' + log.topics[2].slice(26)) continue;
        }
      }
      keep.push(p);
    }
    const dropped = payments.last.length - keep.length;
    if (dropped) {
      payments.last = keep; payments.collected = keep.length;
      payments.atomic = keep.reduce((a, p) => a + BigInt(p.amount), 0n).toString();
    }
    return dropped;
  }

  async balance() { return BigInt(await this.call('eth_getBalance', [this.address, 'latest'])); }

  /**
   * Submit the payer's signed authorization and wait for it to be mined. One at a time, so nonces never clash.
   * Returns { settled: true, transaction, gasUsed, block } or throws with a message the agent can read.
   */
  settle(authorization, signature) {
    const run = this.queue.then(() => this.#settle(authorization, signature));
    this.queue = run.catch(() => {});
    return run;
  }

  async #settle(a, signature) {
    const data = transferWithAuthorizationData(a, signature);
    const tx = { from: this.address, to: this.token, data };
    // Simulate first: a bad or already-used authorization fails here and costs nothing.
    let gas;
    try { gas = BigInt(await this.call('eth_estimateGas', [tx])); } catch (e) { throw new Error(`USD₮0 refused the payment: ${e.message}`); }
    gas = gas + gas / 4n;
    const [nonce, gasPrice] = await Promise.all([this.call('eth_getTransactionCount', [this.address, 'pending']), this.call('eth_gasPrice', [])]);
    const cost = gas * BigInt(gasPrice);
    if ((await this.balance()) < cost) throw new Error('the gateway\'s settler wallet is out of OKB for gas; payment not taken');
    const { raw, hash } = signTx(this.key, { nonce: BigInt(nonce), gasPrice: BigInt(gasPrice), gas, to: this.token, data });
    await this.call('eth_sendRawTransaction', [raw]);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const rc = await this.call('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (!rc) continue;
      const used = BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice || gasPrice);
      this.stats.gasSpentWei += used;
      if (rc.status !== '0x1') { this.stats.failed++; throw new Error(`settlement transaction ${hash} failed on chain`); }
      this.stats.settled++; this.stats.last = { transaction: hash, at: Date.now() };
      this.log(`x402 payment collected on X Layer: ${hash}`);
      return { settled: true, transaction: hash, gasUsed: Number(rc.gasUsed), block: Number(rc.blockNumber) };
    }
    throw new Error(`settlement transaction ${hash} was sent but not mined within 60 seconds`);
  }
}
