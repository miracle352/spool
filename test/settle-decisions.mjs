// Offline checks for x402 collection (transaction signing) and the upload decision log.
import assert from 'node:assert/strict';
import { signTx, addressOfKey, transferWithAuthorizationData } from '../src/settle.js';
import { DecisionLog, entryHash, GENESIS } from '../src/decisions.js';
import { signAuthorization } from '../src/x402.js';

let n = 0;
const ok = (name) => console.log(`  PASS ${name}`, ++n);

// The signed-transaction example from EIP-155 itself.
const K = '4646464646464646464646464646464646464646464646464646464646464646';
assert.equal(addressOfKey(K), '0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f');
const t = signTx(K, { nonce: 9n, gasPrice: 20000000000n, gas: 21000n, to: '0x3535353535353535353535353535353535353535', value: 10n ** 18n, data: '0x', chainId: 1n });
assert.equal(t.raw, '0xf86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025a028ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276a067cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83');
ok('transactions are signed exactly as EIP-155 specifies');

const a = { from: addressOfKey(K), to: '0x06613d91ddabad53e0c81bc68d2560716856184b', value: '1000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '11'.repeat(32) };
const data = transferWithAuthorizationData(a, signAuthorization(K, a));
assert.equal(data.slice(0, 10), '0xe3ee160e');
assert.equal((data.length - 2) / 2, 4 + 9 * 32);
ok('the USD₮0 call carries the signed authorization (transferWithAuthorization, v/r/s)');

const catalog = {};
const log = new DecisionLog(catalog);
const e1 = log.add({ input: 1, allow: true, onChain: true });
const e2 = log.add({ input: 0b1011010, allow: true, onChain: true });
const e3 = log.add({ input: 0b10000001, allow: false, onChain: true });
assert.equal(e1.prev, GENESIS);
assert.equal(e2.prev, e1.h);
assert.equal(e3.h, entryHash(e3));
assert.equal(catalog.decisions.head, e3.h);
const tampered = { ...e2, allow: false };
assert.notEqual(entryHash(tampered), e2.h);
ok('decisions are chained by SHA-256, and changing one breaks its hash');
const v = log.view({ after: 1 });
assert.deepEqual(v.entries.map((e) => e.n), [2, 3]);
assert.ok(!JSON.stringify(v).match(/bucket|key/i));
ok('the public view has no bucket names, file names or keys');
console.log(`\n${n} passed`);
