// Publish to DeWEB: turn a bucket (or Spool's own console) into a website on X Layer DeWEB, at the circuit's container.
// The gateway only plans: it reads the chain with TapeKit, works out which files are new or changed, and returns the
// exact transactions. The browser sends them from the holder's wallet (OKX Wallet, MetaMask...), so Spool never holds
// a private key. Writing is gas only: DeWEB's monthly fee on X Layer is read from the chain and is currently zero.
import { createChainKernel, XLAYER_MAINNET } from '@taperelay/client/vendor/tapekit-kernel/index.js';
import { encodeCall, decodeResult, bytesToHex } from '@taperelay/client/vendor/tapekit-kernel/abi.js';
import { SITE_CHUNK, SITE_MAX_CHUNKS, SELECTORS } from '@taperelay/client';
import { createHash } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3.js';

const sel = (sig) => '0x' + Buffer.from(keccak_256(new TextEncoder().encode(sig))).toString('hex').slice(0, 8);
const SEL = { bind: sel('bind(string,address,uint256)'), monthlyFee: sel('monthlyFee()') };
const PATH = /^[A-Za-z0-9._~!$&'()*+,;=:@-]+(\/[A-Za-z0-9._~!$&'()*+,;=:@-]+)*$/;
const REGISTRY = XLAYER_MAINNET.registries[0];
const BINDING = XLAYER_MAINNET.binding;
const RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
export const MAX_PUBLISH_BYTES = 2 * 1024 * 1024; // keeps one publish well inside a small OKB balance
const PROTECTED = /^\.well-known\//;              // TapeRelay's discovery file lives here: never overwrite it

const sha256Hex = (b) => createHash('sha256').update(b).digest('hex');

async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) { last = e; }
  }
  throw new Error(`X Layer RPC unreachable: ${last?.message}`);
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);

export class DeWeb {
  constructor({ account }) {
    this.account = account; // e.g. 1421.2.265.tape
    this.kernel = createChainKernel({ network: XLAYER_MAINNET });
  }

  /** Who owns the site, where it lives, and whether DeWEB shows it yet. */
  async site() {
    const r = await this.kernel.resolve(this.account, { fresh: true });
    if (!r.container) throw new Error(`Could not find ${this.account} on X Layer (${r.status}).`);
    const [fee] = decodeResult(['uint'], await call(BINDING, SEL.monthlyFee));
    const [gasPrice, balance] = await Promise.all([rpc('eth_gasPrice', []), rpc('eth_getBalance', [r.holder, 'latest'])]);
    return {
      name: r.name, container: r.container, holder: r.holder, status: r.status, paid: !!r.paid, paidUntil: Number(r.paidUntil || 0),
      tokenId: String(r.tokenId), cpu: String(r.cpu), area: String(r.area), monthlyFee: fee.toString(), gasPrice, balance,
      url: `https://${r.tokenId}-${r.area}-${r.cpu}.tapekit.org/`, tape: `tape://${r.name}/`,
    };
  }

  async fileInfo(container, path) {
    const out = await call(REGISTRY, encodeCall(SELECTORS.fileInfo, ['address', 'string'], [container, path]));
    const [size, contentType, sha, , chunkCount] = decodeResult(['uint', 'string', 'bytes32', 'uint', 'uint'], out);
    return { size: Number(size), contentType, sha256: sha.slice(2), chunkCount: Number(chunkCount) };
  }

  /**
   * files: [{ path, contentType, bytes: Buffer }]. Returns the plan plus the transactions to send, in order.
   * Files already on chain with the same bytes need no transactions, so re-running after a publish verifies it.
   */
  async plan(files) {
    if (!files.length) throw new Error('There are no files to publish.');
    const site = await this.site();
    const total = files.reduce((n, f) => n + f.bytes.length, 0);
    if (total > MAX_PUBLISH_BYTES) throw new Error(`That's ${(total / 1048576).toFixed(1)} MiB; one publish is limited to 2 MiB to keep gas small.`);
    const txs = [];
    const out = [];
    if (!site.paid) {
      if (BigInt(site.monthlyFee) !== 0n) throw new Error('DeWEB charges a monthly fee on X Layer now; activate the name in the TapeOut console first.');
      txs.push({ to: BINDING, data: encodeCall(SEL.bind, ['string', 'address', 'uint256'], [site.name, site.container, 120]), value: '0x0', label: `Turn on ${site.name} on DeWEB (no fee on X Layer)` });
    }
    for (const f of files) {
      if (!PATH.test(f.path) || f.path.split('/').some((x) => x === '.' || x === '..')) throw new Error(`"${f.path}" can't be a DeWEB path.`);
      if (PROTECTED.test(f.path)) throw new Error(`"${f.path}" is reserved for TapeRelay's discovery file.`);
      if (f.bytes.length < 1 || f.bytes.length > SITE_CHUNK * SITE_MAX_CHUNKS) throw new Error(`"${f.path}" must be between 1 byte and 8.4 MB.`);
      const sha = sha256Hex(f.bytes);
      const info = await this.fileInfo(site.container, f.path);
      const chunks = Math.ceil(f.bytes.length / SITE_CHUNK);
      const resumable = info.chunkCount > 0 && info.sha256 === sha && info.contentType === f.contentType && info.chunkCount <= chunks
        && info.size === Math.min(f.bytes.length, info.chunkCount * SITE_CHUNK);
      const from = resumable ? info.chunkCount : 0;
      const chunkAt = (i) => bytesToHex(f.bytes.subarray(i * SITE_CHUNK, (i + 1) * SITE_CHUNK));
      for (let i = from; i < chunks; i++) {
        const data = i === 0
          ? encodeCall(SELECTORS.putFile, ['address', 'string', 'string', 'bytes32', 'bytes'], [site.container, f.path, f.contentType, `0x${sha}`, chunkAt(0)])
          : encodeCall(SELECTORS.appendChunk, ['address', 'string', 'uint256', 'bytes'], [site.container, f.path, i, chunkAt(i)]);
        txs.push({ to: REGISTRY, data, value: '0x0', label: chunks > 1 ? `${f.path} (part ${i + 1} of ${chunks})` : f.path });
      }
      out.push({ path: f.path, size: f.bytes.length, contentType: f.contentType, sha256: sha, txs: chunks - from, state: from === chunks ? 'on chain' : from ? 'resume' : info.chunkCount ? 'changed' : 'new' });
    }
    // Rough gas: storing bytes dominates (about 230 gas per byte measured on X Layer), plus a base per transaction.
    const bytesToWrite = out.filter((f) => f.txs).reduce((n, f) => n + f.size, 0);
    const gas = BigInt(Math.round(bytesToWrite * 235 + txs.length * 120_000));
    const costWei = gas * BigInt(site.gasPrice);
    return { site, files: out, txs, bytes: bytesToWrite, estimate: { gas: gas.toString(), okb: Number(costWei) / 1e18 } };
  }
}
