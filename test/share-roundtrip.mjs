// Share links: Spool stores a copy in TapeRelay's encrypted-file format and builds a link for TapeRelay's player.
// This opens that link with the official client, the same way the player does, and checks every byte.
// Run: node test/share-roundtrip.mjs
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseShareLink, readEncryptedFileWithKey } from '@taperelay/client';
import { DevNode } from '../src/devnode.js';
import { TapeRelayBackend } from '../src/backends/taperelay.js';

const dir = await mkdtemp(join(tmpdir(), 'share-'));
const nodes = [];
for (let i = 1; i <= 3; i++) {
  const name = `dev${i}.spool.local:4246`;
  const node = await new DevNode(join(dir, `node${i}`), { name }).init();
  const { port } = await node.listen(0);
  nodes.push({ name, port });
}
const backend = await (await TapeRelayBackend.forDevNode({ dataDir: dir, nodes })).init();

let failed = 0;
for (const size of [1, 1000, (1 << 20) - 16, 3 * (1 << 20) + 12345]) {
  const data = randomBytes(size);
  const r = await backend.putShare([data], { name: 'clip.bin', contentType: 'application/octet-stream' });
  const link = parseShareLink(r.url);
  const { bytes, manifest } = await readEncryptedFileWithKey(backend.client, backend.servers, link.envelope, link.fileKey);
  const got = Buffer.from(bytes);
  if (manifest.name !== 'clip.bin') failed++;
  const ok = got.equals(data) && r.url.startsWith('https://www.taperelay.com/f/');
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${size} bytes, ${r.objects.length} objects, key only after #: ${!new URL(r.url).pathname.includes(r.url.split('#k=')[1]?.slice(0, 8))}`);
}
console.log(failed ? `${failed} failed` : 'share links open with the official client');
process.exit(failed ? 1 : 0);
