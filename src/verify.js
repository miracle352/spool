// Verify on X Layer: read the circuit's own records from the chain with TapeKit and check them against this gateway.
// - who holds the circuit, and its container (TapeKit's identity resolution, cross-checked across RPC nodes)
// - the servers the holder registered on chain (TapeRelay's discovery file, SHA-256 checked by TapeKit)
// - that every server this gateway stores on is one of them
// - whether the circuit's DeWEB site is active, and until when
// All public chain data: no keys involved, so anyone can run the check.
import { createChainKernel, XLAYER_MAINNET } from '@taperelay/client/vendor/tapekit-kernel/index.js';
import { readDiscovery } from '@taperelay/client';
import { DeWeb } from './deweb.js';
import { USDT0 } from './x402.js';

export class Verifier {
  constructor({ account, servers }) {
    this.account = account;
    this.servers = servers;
    this.kernel = createChainKernel({ network: XLAYER_MAINNET });
    this.cache = null;
  }

  async check({ fresh = false } = {}) {
    if (!fresh && this.cache && Date.now() - this.cache.at < 60_000) return this.cache;
    const r = await this.kernel.resolve(this.account, { fresh: true });
    if (!r.container) return (this.cache = { at: Date.now(), ok: false, error: `${this.account} was not found on X Layer (${r.status}).` });
    const d = await readDiscovery(this.kernel, r, this.account);
    const onChain = new Set(d.serverNames || []);
    const servers = this.servers.map((name) => ({ name, onChain: onChain.has(name) }));
    const ok = d.status === 'ok' && servers.length > 0 && servers.every((s) => s.onChain);
    let index = null;
    try { index = await new DeWeb({ account: this.account }).fileInfo(r.container, 'index.html'); } catch { /* optional */ }
    const N = XLAYER_MAINNET;
    const out = {
      at: Date.now(), ok,
      chain: 'X Layer', chainId: 196, block: r.block ? Number(BigInt(r.block)) : null,
      circuit: r.name, holder: r.holder, container: r.container, processor: r.cpuName ? `#${r.cpu} ${r.cpuName}` : `#${r.cpu}`,
      discovery: { status: d.status, sha256: d.sha256 || null, servers: d.primaryNames || [], reason: d.reason || null },
      servers,
      deweb: { active: !!r.paid, paidUntil: Number(r.paidUntil || 0), url: `https://${r.tokenId}-${r.area}-${r.cpu}.tapekit.org/`,
        index: index && index.chunkCount ? { size: index.size, sha256: index.sha256, contentType: index.contentType, parts: index.chunkCount } : null },
      contracts: {
        circuits: r.circuits || null, factory: N.factory, opener: N.opener, siteRegistry: N.registries[0], domainBinding: N.binding, usdt0: USDT0,
      },
      explorer: `https://www.oklink.com/xlayer/address/${r.container}`,
    };
    return (this.cache = out);
  }
}
