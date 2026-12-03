// Spool's upload rule as a public TapeOut circuit on X Layer.
//
// Every upload through the gateway is decided by the same 8 yes/no facts. The rule that combines them is taped out as a
// NAND circuit on Spool's own TapeOut processor, so anyone can read it on chain and nobody (the operator included)
// can quietly change quotas, prices or who may write. The gateway allows an upload only when the circuit's answer
// and the same rule written in plain code here both say yes. Since there are only 256 possible inputs, the gateway
// reads every answer from the chain once and keeps them, so uploads stay fast and reading costs nothing.
import { createHash } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeCall, decodeResult } from '@taperelay/client/vendor/tapekit-kernel/abi.js';

export const INPUTS = [
  ['owner', 'signed with the gateway owner\'s keys'],
  ['testKey', 'signed with a self-serve test key'],
  ['agentPaid', 'an x402 payment for this upload was verified on X Layer'],
  ['keyActive', 'the test key has not expired'],
  ['fitsQuota', 'the upload fits in what the key may still store'],
  ['sizeOk', 'the upload is within the size it was allowed or paid for'],
  ['ownBucket', 'the upload goes to the requester\'s own bucket'],
  ['paused', 'the operator has paused uploads for everyone'],
];
export const N_IN = INPUTS.length; // 8
export const N_OUT = 1;
export const VERSION = 'spool-upload-rule-v1';

/** The rule in plain code: the circuit must agree with this on all 256 inputs. */
export function rule(b) {
  if (b.paused) return false;
  const shared = b.sizeOk && b.ownBucket;
  return !!(b.owner || (b.testKey && b.keyActive && b.fitsQuota && shared) || (b.agentPaid && shared));
}

export const bitsOf = (v) => Object.fromEntries(INPUTS.map(([k], i) => [k, ((v >> i) & 1) === 1]));
export const valueOf = (b) => INPUTS.reduce((v, [k], i) => v | ((b[k] ? 1 : 0) << i), 0);

/** Build the netlist (TapeOut TAP-02: NAND records of opcode 0x00 plus two 24-bit big-endian signal indexes). */
export function buildNetlist() {
  const recs = [];
  let next = 2 + N_IN; // 0 = const 0, 1 = const 1, 2.. = inputs
  const nand = (a, b) => { recs.push([a, b]); return next++; };
  const not = (a) => nand(a, a);
  const and = (a, b) => not(nand(a, b));
  const inp = Object.fromEntries(INPUTS.map(([k], i) => [k, 2 + i]));
  // shared = sizeOk & ownBucket
  const shared = and(inp.sizeOk, inp.ownBucket);
  // t = testKey & keyActive & fitsQuota & shared
  const t = and(and(inp.testKey, inp.keyActive), and(inp.fitsQuota, shared));
  // a = agentPaid & shared
  const a = and(inp.agentPaid, shared);
  // any = owner | t | a  ==  NAND(!owner, NOT(t|a)),  t|a == NAND(!t, !a)
  const tOrA = nand(not(t), not(a));
  const any = nand(not(inp.owner), not(tOrA));
  // allow = any & !paused  ==  NOT(NAND(any, !paused)); the last record is the output
  and(any, not(inp.paused));
  const bytes = Buffer.alloc(recs.length * 7);
  recs.forEach(([x, y], i) => { bytes[i * 7] = 0; bytes.writeUIntBE(x, i * 7 + 1, 3); bytes.writeUIntBE(y, i * 7 + 4, 3); });
  return { bytes, gates: recs.length, nIn: N_IN, nOut: N_OUT };
}

/** Run a netlist the way TapeOut's eval does (used to check the netlist before it is taped out). */
export function simulate(bytes, nIn, v) {
  const sig = [0, 1];
  for (let i = 0; i < nIn; i++) sig.push((v >> i) & 1);
  for (let o = 0; o < bytes.length; o += 7) {
    if (bytes[o] !== 0) throw new Error(`unknown opcode ${bytes[o]}`);
    const x = bytes.readUIntBE(o + 1, 3), y = bytes.readUIntBE(o + 4, 3);
    if (x >= sig.length || y >= sig.length) throw new Error('netlist reads a signal that does not exist yet');
    sig.push(1 - (sig[x] & sig[y]));
  }
  return sig[sig.length - 1];
}

export const NETLIST = buildNetlist();
export const NETLIST_KECCAK = '0x' + Buffer.from(keccak_256(NETLIST.bytes)).toString('hex');
export const NETLIST_SHA256 = createHash('sha256').update(NETLIST.bytes).digest('hex');
for (let v = 0; v < 1 << N_IN; v++) {
  if ((simulate(NETLIST.bytes, N_IN, v) === 1) !== rule(bitsOf(v))) throw new Error(`policy netlist disagrees with the rule at ${v}`);
}

const sel = (s) => '0x' + Buffer.from(keccak_256(new TextEncoder().encode(s))).toString('hex').slice(0, 8);
export const SEL = {
  createCPU: sel('createCPU(string,string,string,uint256,uint256)'), deployFee: sel('deployFee()'), protocolFee: sel('protocolFee()'), isCPU: sel('isCPU(address)'),
  mint: sel('mint(uint256,uint256)'), mintPrice: sel('mintPrice()'), tProtocolFee: sel('protocolFee()'), NAND: sel('NAND()'), balanceOf1155: sel('balanceOf(address,uint256)'),
  tapeout: sel('tapeout(bytes,uint32,uint32)'), TAPEOUT_FEE: sel('TAPEOUT_FEE()'), transistors: sel('transistors()'), nextId: sel('nextId()'),
  eval: sel('eval(uint256,bytes)'), netlist: sel('netlist(uint256)'), circuitInfo: sel('circuitInfo(uint256)'), ownerOf: sel('ownerOf(uint256)'),
};
export const FACTORY = '0x1f09daefa827f02cbb40967cc91b259763760761';
const RPCS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
export async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.error) throw Object.assign(new Error(j.error.message), { rpc: true });
      return j.result;
    } catch (e) { last = e; if (e.rpc) throw e; }
  }
  throw new Error(`X Layer RPC unreachable: ${last?.message}`);
}
export async function call(to, data, from) {
  for (let attempt = 0; ; attempt++) {
    const out = await rpc('eth_call', [{ to, data, ...(from ? { from } : {}) }, 'latest']);
    if (out && out !== '0x') return out;
    if (attempt >= 5) throw new Error('X Layer returned no data. The newest block may not have reached every RPC node yet; try again in a few seconds.');
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
}
const hexBytes = (x) => (typeof x === 'string' ? Buffer.from(x.replace(/^0x/, ''), 'hex') : Buffer.from(x));

/** The live rule: the taped-out circuit plus the plain-code mirror. */
export class Policy {
  constructor() { this.circuit = null; this.table = null; this.error = null; this.checkedAt = 0; }

  /** Point at a taped-out circuit and read all 256 answers from the chain. Throws if it isn't Spool's rule. */
  async load({ circuits, id }) {
    const info = decodeResult(['uint', 'uint', 'uint', 'uint'], await call(circuits, encodeCall(SEL.circuitInfo, ['uint256'], [id])));
    const [nl] = decodeResult(['bytes'], await call(circuits, encodeCall(SEL.netlist, ['uint256'], [id])));
    const [isCpu] = decodeResult(['bool'], await call(FACTORY, encodeCall(SEL.isCPU, ['address'], [circuits])));
    const [owner] = decodeResult(['address'], await call(circuits, encodeCall(SEL.ownerOf, ['uint256'], [id])));
    if (!isCpu) throw new Error('That contract is not a processor made by the TapeOut factory.');
    if (Number(info[0]) !== N_IN || Number(info[1]) !== N_OUT || Number(info[2]) !== 0) throw new Error('The circuit has the wrong shape for Spool\'s rule.');
    if (!hexBytes(nl).equals(NETLIST.bytes)) throw new Error('The circuit\'s netlist is not Spool\'s upload rule.');
    const table = new Uint8Array(1 << N_IN);
    const vs = [...table.keys()];
    for (let i = 0; i < vs.length; i += 16) {
      await Promise.all(vs.slice(i, i + 16).map(async (v) => {
        const [out] = decodeResult(['bytes'], await call(circuits, encodeCall(SEL.eval, ['uint256', 'bytes'], [id, '0x' + v.toString(16).padStart(2, '0')])));
        table[v] = hexBytes(out)[0];
      }));
    }
    const mismatch = vs.filter((v) => (table[v] === 1) !== rule(bitsOf(v)));
    if (mismatch.length) throw new Error(`The circuit disagrees with the rule on ${mismatch.length} inputs.`);
    this.circuit = { circuits, id: Number(id), owner, gates: Number(info[3]) };
    this.table = table; this.error = null; this.checkedAt = Date.now();
    return this.describe();
  }

  /** Decide an upload. Returns { allow, circuit, mirror, onChain }. */
  decide(b) {
    const v = valueOf(b);
    const mirror = rule(b);
    const circuit = this.table ? this.table[v] === 1 : null;
    return { allow: mirror && (circuit === null || circuit), mirror, circuit, onChain: !!this.table, input: v };
  }

  describe() {
    return {
      version: VERSION, inputs: INPUTS.map(([name, meaning], bit) => ({ bit, name, meaning })),
      gates: NETLIST.gates, netlistKeccak: NETLIST_KECCAK, netlistSha256: NETLIST_SHA256,
      circuit: this.circuit, vectorsChecked: this.table ? this.table.length : 0, checkedAt: this.checkedAt || null, error: this.error,
      allowCount: this.table ? this.table.reduce((n, x) => n + x, 0) : null,
    };
  }
}

// ---------- taping the rule out on X Layer ----------
// Spool's own TapeOut processor would cost 0.1 BEM through the factory today, so the rule is taped out on an existing
// public processor whose NAND gates are sold for OKB: the circuit itself (and its NFT) still belongs to the circuit
// holder, and nobody, the processor's creator included, can change a taped-out netlist.
export const DEFAULT_PROCESSOR = '0xda659f36172e644424d4c009bdcec23818f0a2f9'; // "RuleChip", processor #224
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** The two transactions the holder's wallet sends: buy the NAND gates, then tape out the rule. */
export async function planTapeout({ holder, processor = DEFAULT_PROCESSOR }) {
  const [t] = decodeResult(['address'], await call(processor, SEL.transistors));
  const [nandId] = decodeResult(['uint'], await call(t, SEL.NAND));
  const [price] = decodeResult(['uint'], await call(t, SEL.mintPrice));
  const [pf] = decodeResult(['uint'], await call(t, SEL.tProtocolFee));
  const [fee] = decodeResult(['uint'], await call(processor, SEL.TAPEOUT_FEE));
  const [have] = decodeResult(['uint'], await call(t, encodeCall(SEL.balanceOf1155, ['address', 'uint256'], [holder, nandId])));
  let name = ''; try { [name] = decodeResult(['string'], await call(processor, '0x06fdde03')); } catch { /* optional */ }
  const need = BigInt(NETLIST.gates);
  const buy = have >= need ? 0n : need - have;
  const mintValue = buy ? buy * price + pf : 0n;
  const txs = [];
  if (buy) txs.push({ to: t, value: '0x' + mintValue.toString(16), data: encodeCall(SEL.mint, ['uint256', 'uint256'], [nandId, buy]), label: `Buy ${buy} NAND gates on ${name || 'the processor'}` });
  txs.push({ to: processor, value: '0x' + fee.toString(16), data: encodeCall(SEL.tapeout, ['bytes', 'uint256', 'uint256'], ['0x' + NETLIST.bytes.toString('hex'), N_IN, N_OUT]), label: `Tape out Spool's upload rule (${NETLIST.gates} gates)` });
  // Check against the chain before anyone signs: the purchase must go through from this wallet.
  let simulated = null;
  try { if (buy) await rpc('eth_estimateGas', [{ from: holder, to: t, data: txs[0].data, value: txs[0].value }]); simulated = true; }
  catch (e) { simulated = false; throw new Error(`Buying the gates would fail from ${holder}: ${e.message}`); }
  const [gasPrice, balance] = await Promise.all([rpc('eth_gasPrice', []), rpc('eth_getBalance', [holder, 'latest'])]);
  const gas = BigInt(txs.length) * 400_000n;
  const fees = mintValue + fee;
  return {
    processor: { address: processor, name, transistors: t, nandId: nandId.toString() }, gates: NETLIST.gates, have: have.toString(), buy: buy.toString(),
    txs, simulated, cost: { fees: Number(fees) / 1e18, gas: Number(gas * BigInt(gasPrice)) / 1e18, total: Number(fees + gas * BigInt(gasPrice)) / 1e18 },
    balance: Number(BigInt(balance)) / 1e18, netlistKeccak: NETLIST_KECCAK,
  };
}

/** After the tape-out transaction: find the new circuit's ID in its receipt and check it belongs to the holder. */
export async function findTapedOut(txHash, { holder, processor = DEFAULT_PROCESSOR }) {
  const rc = await rpc('eth_getTransactionReceipt', [txHash]);
  if (!rc) throw new Error('That transaction has no receipt yet. Wait a few seconds and try again.');
  if (rc.status !== '0x1') throw new Error('That transaction failed on chain.');
  const log = rc.logs.find((l) => l.address.toLowerCase() === processor.toLowerCase() && l.topics[0] === TRANSFER && l.topics.length === 4
    && BigInt(l.topics[1]) === 0n && ('0x' + l.topics[2].slice(-40)).toLowerCase() === holder.toLowerCase());
  if (!log) throw new Error('No new circuit for the holder in that transaction.');
  return { circuits: processor, id: Number(BigInt(log.topics[3])), tx: txHash };
}
