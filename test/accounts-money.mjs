// Hosted accounts and money: hourly billing adds up exactly, the balance raises the limit, and a USD₮0 top-up is
// collected before it is credited. Runs offline: a local store, and a stand-in settler instead of X Layer.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Catalog } from '../src/catalog.js';
import { Accounts, GB, toAtomic, fromAtomic } from '../src/accounts.js';
import { Spool } from '../src/server.js';
import { LocalBackend } from '../src/backends/local.js';
import { X402, signAuthorization } from '../src/x402.js';
import { addressOfKey } from '../src/settle.js';
import { S3Client } from '../src/s3client.js';

let n = 0;
const ok = (name) => console.log(`  PASS ${name}`, ++n);
const dir = await mkdtemp(join(tmpdir(), 'spool-money-'));

// ---------- amounts ----------
assert.equal(toAtomic('1.5'), 1_500_000n);
assert.equal(toAtomic('0.000001'), 1n);
assert.equal(toAtomic('1.0000001'), null);
assert.equal(toAtomic('-1'), null);
assert.equal(fromAtomic(-1_250_000n), '-1.250000');
ok('USD₮0 amounts convert both ways with 6 decimals, and bad amounts are refused');

// ---------- billing ----------
{
  const catalog = new Catalog(join(dir, 'bill.json'));
  const acc = new Accounts(catalog, { freeBytes: 5 * GB, pricePerGBMonth: '0.06' });
  const a = acc.create('1.1.1.1', { bucket: 'billing' });
  const account = acc.get(a.id);
  account.balance = toAtomic('1').toString();
  // Pretend the bucket holds 15 GB: 10 GB over the free 5 GB, at $0.06 a GB-month = $0.60 for a 30-day month.
  acc.used = () => 15 * GB;
  const start = account.billedAt;
  for (let h = 1; h <= 30 * 24; h++) acc.bill(start + h * 3_600_000);
  assert.equal(fromAtomic(account.spent), '0.600000');
  assert.equal(fromAtomic(account.balance), '0.400000');
  ok('a month of hourly charges for 10 GB over the free allowance comes to exactly $0.60');

  acc.used = () => 3 * GB;
  const before = account.balance;
  acc.bill(start + 31 * 86_400_000);
  assert.equal(account.balance, before);
  ok('storage under the free allowance costs nothing');

  account.balance = toAtomic('0.06').toString();
  assert.equal(acc.limit(account), 6 * GB);
  account.balance = '-5';
  assert.equal(acc.limit(account), 5 * GB);
  ok('the limit is the free allowance plus a month of storage the balance pays for, and never less than free');

  account.balance = '0';
  acc.freeBytes = 8 * GB;
  assert.equal(acc.limit(account), 8 * GB);
  acc.freeBytes = 1 * GB;
  assert.equal(acc.limit(account), 5 * GB);
  ok('raising the free allowance reaches existing accounts; lowering it never takes away what they signed up with');
}

// ---------- top-up through the gateway ----------
{
  const catalog = await new Catalog(join(dir, 'catalog.json')).load();
  const ownerKey = { accessKey: 'OWNER', secretKey: 'owner-secret' };
  const payee = '0x' + randomBytes(20).toString('hex');
  const spool = new Spool({
    backend: new LocalBackend(join(dir, 'store')), catalog, dataDir: dir, masterKey: randomBytes(32),
    credentials: new Map([[ownerKey.accessKey, ownerKey.secretKey]]),
  });
  spool.accounts = new Accounts(catalog, { freeBytes: 1024 });
  spool.x402 = new X402({ payTo: payee, bucket: 'agents', perMiB: '0.01', min: '0.001', dataDir: dir, offline: true });
  const settled = [];
  spool.settler = { settle: async (authorization, signature) => { settled.push({ authorization, signature }); return { settled: true, transaction: '0x' + 'ab'.repeat(32), block: 1 }; } };
  const { port } = await spool.listen(0, '127.0.0.1');
  const endpoint = `http://127.0.0.1:${port}`;

  const signup = await (await fetch(endpoint + '/_spool/signup', { method: 'POST', body: JSON.stringify({ bucket: 'paying', terms: true }) })).json();
  const c = new S3Client({ endpoint, accessKey: signup.accessKey, secretKey: signup.secretKey });
  const topup = (amount, headers = {}) => {
    const qs = c.query({ amount });
    return fetch(`${endpoint}/_spool/account/topup?${qs}`, { method: 'POST', headers: c.sign('POST', '/_spool/account/topup', qs, headers) });
  };

  let r = await topup('0.05');
  assert.equal(r.status, 400);
  r = await topup('2');
  assert.equal(r.status, 402);
  const req = (await r.json()).accepts[0];
  assert.equal(req.amount, '2000000');
  assert.equal(req.payTo, payee);
  ok('a top-up quotes the exact amount to pay in USD₮0, and refuses amounts under $0.10');

  const payer = randomBytes(32).toString('hex');
  const pay = (value, to = payee) => {
    const a = { from: addressOfKey(payer), to, value, validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: '0x' + randomBytes(32).toString('hex') };
    return Buffer.from(JSON.stringify({ x402Version: 2, network: 'eip155:196', payload: { authorization: a, signature: signAuthorization(payer, a) } })).toString('base64');
  };
  r = await topup('2', { 'x-payment': pay('1000000') });
  assert.equal(r.status, 402);
  r = await topup('2', { 'x-payment': pay('3000000') });
  assert.equal(r.status, 402);
  assert.equal(settled.length, 0);
  ok('a payment for the wrong amount is refused before anything is collected');

  r = await topup('2', { 'x-payment': pay('2000000') });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.balance, '2.000000');
  assert.equal(settled.length, 1);
  const view = await (await fetch(`${endpoint}/_spool/account`, { headers: c.sign('GET', '/_spool/account', '') })).json();
  assert.equal(view.balance, '2.000000');
  assert.equal(view.topups[0].transaction, '0x' + 'ab'.repeat(32));
  assert.ok(view.limit > 1024 + 30 * GB);
  ok('a collected payment is credited, recorded with its X Layer transaction, and raises the limit');

  spool.settler.settle = async () => { throw new Error('USD₮0 refused the payment: nonce used'); };
  r = await topup('2', { 'x-payment': pay('2000000') });
  assert.equal(r.status, 402);
  const after = await (await fetch(`${endpoint}/_spool/account`, { headers: c.sign('GET', '/_spool/account', '') })).json();
  assert.equal(after.balance, '2.000000');
  ok('if the payment can\'t be collected on chain, nothing is credited');

  // ---------- a full circuit ----------
  const MiB = 1 << 20;
  spool.backend.usage = async () => ({ relay1: { used: 10 * MiB, quota: 10 * MiB + 300 * MiB }, relay2: { used: 0, quota: 5 * GB } });
  await spool.refreshCapacity();
  assert.equal(spool.roomLeft(), 300 * MiB - 256 * MiB);
  const put = (key, bytes) => { const path = `/paying/${key}`; const h = c.sign('PUT', path, '', { 'content-length': String(bytes) }); return fetch(endpoint + path, { method: 'PUT', headers: h, body: Buffer.alloc(bytes) }); };
  r = await put('small.bin', 10 * MiB);
  assert.equal(r.status, 200);
  r = await put('too-big.bin', 40 * MiB);
  assert.equal(r.status, 507);
  assert.match(await r.text(), /storage is full right now/);
  ok('uploads stop with a clear message before the fullest server runs out, counting what was just stored');

  r = await fetch(endpoint + '/_spool/signup', { method: 'POST', body: JSON.stringify({ bucket: 'late-comer', terms: true }) });
  assert.equal(r.status, 503);
  spool.backend.usage = async () => ({ relay1: { used: 0, quota: 50 * GB } });
  await spool.refreshCapacity();
  r = await put('too-big.bin', 40 * MiB);
  assert.equal(r.status, 200);
  ok('sign-ups pause while space is short, and everything resumes once more space is bought');

  await spool.close();
}
console.log(`\n${n} passed`);
