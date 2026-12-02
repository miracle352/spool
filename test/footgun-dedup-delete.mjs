// Reproduces a data-loss footgun in TapeStore's delete when two files share content, using the official
// @tapestore/client against a local devnode. Run: node test/footgun-dedup-delete.mjs
//
// TapeRelay stores identical chunks once per container. `store.remove(manifest, { keep })` releases every object of
// the file except those used by files listed in `keep`. An app that deletes "just this one file" with keep: [] (or
// forgets one file) silently breaks every other file that shares a chunk with it.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTapeStore } from '@tapestore/client';
import { DevNode } from '../src/devnode.js';
import { TapeRelayBackend } from '../src/backends/taperelay.js';

const dir = await mkdtemp(join(tmpdir(), 'footgun-'));
const node = await new DevNode(join(dir, 'node')).init();
const { port } = await node.listen(0);
// Reuse Spool's devnode wiring only to mint a throwaway circuit key; the test itself uses the official TapeStore API.
const backend = await TapeRelayBackend.forDevNode({ dataDir: dir, port });
const store = createTapeStore({ auth: backend.auth, account: backend.account, servers: backend.servers, client: backend.client });

const shared = randomBytes(3 << 20);                      // 3 MiB of shared content
const a = new Uint8Array([...shared, ...randomBytes(10)]);  // report-final.pdf
const b = new Uint8Array([...shared, ...randomBytes(10)]);  // report-final-v2.pdf (same first 3 chunks)

const fa = await store.upload(a, { name: 'report-final.pdf' });
const fb = await store.upload(b, { name: 'report-final-v2.pdf' });
await Promise.all([fa.settled, fb.settled]);
console.log('uploaded two files that share 3 of their 4 chunks');

const r = await store.remove(fa.manifest, { keep: [] });  // "delete report-final.pdf"
console.log(`removed file A: released ${r.objects} objects (kept ${r.kept})`);

const check = await store.check(fb.manifest);
console.log('file B replica check:', JSON.stringify(check.servers));
try {
  await store.read(fb.manifest);
  console.log('file B still readable (node still serves released objects during retention)');
} catch (e) {
  console.log('file B is now UNREADABLE:', e.message);
}
const missing = Object.values(check.servers).some((s) => s.missing > 0);
console.log(missing
  ? '\nRESULT: deleting file A released chunks that file B still needs. B is no longer counted as stored in this circuit and will be deleted when the node\'s retention period ends.'
  : '\nRESULT: no shared objects were released.');
await node.close();
process.exit(0);
