// The keeper: TapeRelay nodes do not copy data to each other, and checking/repairing copies is left to the app.
// Every sweep lists what each server holds for this circuit, compares it with everything the catalog (and the catalog
// checkpoints) needs, and re-claims or re-uploads whatever is missing from any server.
export class Keeper {
  constructor({ catalog, backend, checkpoints, intervalMs = 30 * 60_000, log = () => {}, note = () => {} }) {
    Object.assign(this, { catalog, backend, checkpoints, intervalMs, log, note });
    this.last = null;
    this.running = false;
  }

  start() {
    this.timer = setInterval(() => this.sweep().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
    setTimeout(() => this.sweep().catch(() => {}), 5_000).unref?.();
    return this;
  }

  stop() { clearInterval(this.timer); }

  needed() {
    const set = new Set();
    for (const b of this.catalog.buckets.values()) for (const e of b.objects.values()) for (const h of e.objects) set.add(h);
    for (const c of this.checkpoints?.history || []) for (const h of c.objects) set.add(h);
    return [...set];
  }

  async sweep({ repair = true } = {}) {
    if (this.running) return this.last;
    this.running = true;
    const started = Date.now();
    try {
      const objects = this.needed();
      if (!objects.length) {
        this.last = { at: started, objects: 0, servers: {}, repaired: 0, ms: Date.now() - started };
        return this.last;
      }
      let h = await this.backend.health(null, objects);
      let repaired = 0;
      const damaged = Object.values(h.servers).some((s) => !s.ok);
      const before = h.servers;
      if (repair && damaged && this.backend.repair) {
        const r = await this.backend.repair(objects);
        repaired = Object.values(r || {}).reduce((a, s) => a + (s.repaired || 0), 0);
        if (repaired) this.note('repair', { bucket: 'all buckets', key: '', objects: repaired });
        h = await this.backend.health(null, objects); // report the state after repair
      }
      this.last = { at: started, objects: objects.length, servers: h.servers, before: damaged ? before : undefined, repaired, ms: Date.now() - started };
      this.log(`keeper: ${objects.length} pieces checked on ${Object.keys(h.servers).length} servers${damaged ? `, repaired ${repaired}` : ', all copies complete'}`);
      return this.last;
    } catch (e) {
      this.last = { at: started, error: e.code || e.message };
      throw e;
    } finally {
      this.running = false;
    }
  }
}
