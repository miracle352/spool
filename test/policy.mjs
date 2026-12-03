// Spool's upload rule: the netlist matches the plain rule on all 256 inputs, the gateway reads a taped-out circuit
// correctly (against a fake X Layer that answers like TapeOut's eval), and a wrong circuit is refused.
// Run: node test/policy.mjs
import { Policy, NETLIST, simulate, rule, bitsOf, SEL, FACTORY, N_IN } from '../src/policy.js';
import { encodeCall } from '@taperelay/client/vendor/tapekit-kernel/abi.js';

const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const bytesResult = (buf) => '0x' + word(32) + word(buf.length) + Buffer.from(buf).toString('hex').padEnd(Math.ceil(buf.length / 32) * 64, '0');
const PROC = '0x' + 'ab'.repeat(20), HOLDER = '0x' + 'cd'.repeat(20);
function fakeChain(netlist, flip = -1) {
  globalThis.fetch = async (_url, { body }) => {
    const { method, params } = JSON.parse(body);
    if (method !== 'eth_call') throw new Error(method);
    const { to, data } = params[0];
    const s = data.slice(0, 10);
    let result;
    if (to === FACTORY && s === SEL.isCPU) result = '0x' + word(1);
    else if (s === SEL.circuitInfo) result = '0x' + word(N_IN) + word(1) + word(0) + word(netlist.length / 7);
    else if (s === SEL.netlist) result = bytesResult(netlist);
    else if (s === SEL.ownerOf) result = '0x' + word(0).slice(0, 24) + HOLDER.slice(2);
    else if (s === SEL.eval) {
      const v = parseInt(data.slice(-64 * 1).slice(0, 2), 16); // first byte of the inputs bytes
      let out = simulate(netlist, N_IN, v); if (v === flip) out ^= 1;
      result = bytesResult(Buffer.from([out]));
    } else throw new Error('unexpected call ' + s);
    return { json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
}
let fails = 0;
const check = (name, ok) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + name); if (!ok) fails++; };

check(`netlist (${NETLIST.gates} gates) agrees with the plain rule on all 256 inputs`, [...Array(256).keys()].every((v) => (simulate(NETLIST.bytes, N_IN, v) === 1) === rule(bitsOf(v))));
check('owner can upload; nobody can while paused', rule({ owner: true }) && !rule({ owner: true, paused: true }));
check('test key needs: not expired, fits quota, right size, own bucket', rule({ testKey: true, keyActive: true, fitsQuota: true, sizeOk: true, ownBucket: true })
  && !rule({ testKey: true, keyActive: false, fitsQuota: true, sizeOk: true, ownBucket: true }) && !rule({ testKey: true, keyActive: true, fitsQuota: false, sizeOk: true, ownBucket: true }));
check('paid agent needs: right size, own bucket', rule({ agentPaid: true, sizeOk: true, ownBucket: true }) && !rule({ agentPaid: true, sizeOk: true, ownBucket: false }));
check('nobody else', !rule({ keyActive: true, fitsQuota: true, sizeOk: true, ownBucket: true }));

fakeChain(NETLIST.bytes);
const p = new Policy();
const d = await p.load({ circuits: PROC, id: 7 });
check('gateway reads all 256 answers from the circuit and they match', d.vectorsChecked === 256 && d.circuit.id === 7 && d.circuit.owner === HOLDER);
const dec = p.decide({ testKey: true, keyActive: true, fitsQuota: true, sizeOk: true, ownBucket: true });
check('uploads are decided by the circuit and the plain rule together', dec.allow && dec.onChain && dec.circuit === true && dec.mirror === true);

fakeChain(NETLIST.bytes, 1);
try { await new Policy().load({ circuits: PROC, id: 7 }); check('a circuit that answers differently is refused', false); }
catch (e) { check('a circuit that answers differently is refused', /disagrees/.test(e.message)); }
const other = Buffer.from(NETLIST.bytes); other[3] ^= 1;
fakeChain(other);
try { await new Policy().load({ circuits: PROC, id: 7 }); check('a different netlist is refused', false); }
catch (e) { check('a different netlist is refused', /not Spool/.test(e.message)); }

console.log(fails ? `\n${fails} failed` : '\nupload rule checks passed');
process.exit(fails ? 1 : 0);
