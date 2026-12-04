// A TapeRelay pitfall, and how to avoid it, with the official @tapestore/client only.
//
// TapeRelay stores identical 1 MiB chunks once per container. `store.remove(manifest, { keep })` releases every
// object of that file except the ones used by the files you list in `keep`. Delete one file with `keep: []` and every
// other file that shares a chunk with it stops being counted as stored, and is deleted when the node's retention runs out.
//
// Runs against a local TapeRelay-compatible node, so it needs no tokens:  node safe-delete.mjs
// (from this folder, after `npm install` in the repository root)
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTapeStore } from '@tapestore/client';
import { DevNode } from '../../src/devnode.js';
import { TapeRelayBackend } from '../../src/backends/taperelay.js';

async function freshStore() {
  const dir = await mkdtemp(join(tmpdir(), 'safe-delete-'));
  const node = await new DevNode(join(dir, 'node')).init();
  const { port } = await node.listen(0);
  // Spool's dev wiring only mints a throwaway circuit key; everything below is the official TapeStore API.
  const b = await TapeRelayBackend.forDevNode({ dataDir: dir, port });
  return { node, store: createTapeStore({ auth: b.auth, account: b.account, servers: b.servers, client: b.client }) };
}

async function twoFilesSharingChunks(store) {
  const shared = randomBytes(3 << 20); // the first 3 MiB are the same, as with two edits of one photo
  const a = await store.upload(new Uint8Array([...shared, ...randomBytes(10)]), { name: 'edit-v1.tif' });
  const b = await store.upload(new Uint8Array([...shared, ...randomBytes(10)]), { name: 'edit-final.tif' });
  await Promise.all([a.settled, b.settled]);
  return [a.manifest, b.manifest];
}

const missing = async (store, manifest) => Object.values((await store.check(manifest)).servers).reduce((n, s) => n + s.missing, 0);

// Wrong: delete "just this file".
{
  const { node, store } = await freshStore();
  const [a, b] = await twoFilesSharingChunks(store);
  const r = await store.remove(a, { keep: [] });
  console.log(`wrong  remove(v1, { keep: [] })        released ${r.objects}, kept ${r.kept}; final.tif now missing ${await missing(store, b)} pieces`);
  await node.close();
}

// Right: pass every other file you still have, so their chunks stay claimed.
{
  const { node, store } = await freshStore();
  const [a, b] = await twoFilesSharingChunks(store);
  const r = await store.remove(a, { keep: [b] });
  console.log(`right  remove(v1, { keep: [final] })   released ${r.objects}, kept ${r.kept}; final.tif missing ${await missing(store, b)} pieces`);
  await node.close();
}

console.log('\nKeep a list of every manifest your app still uses and pass it on every delete, or let a gateway that');
console.log('reference-counts chunks (Spool does) do it for you.');
process.exit(0);
