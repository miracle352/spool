// A public, checkable record of every upload decision.
//
// Each time the upload rule decides an upload, the gateway writes down the 8 yes/no facts it fed the rule (one byte)
// and the answer. Entries are chained by SHA-256, so none can be changed or dropped without breaking every later hash.
// The uploader gets the entry's number and hash back as a receipt, the newest entries are served publicly at
// /_spool/decisions, and a copy is stored on TapeRelay behind the "spool-decisions" pointer. Anyone can take each
// entry's input byte, ask the taped-out circuit on X Layer for its answer (a free read), and check that the gateway
// never allowed what the circuit refuses. No bucket names, file names or keys are written down.
import { createHash } from 'node:crypto';

export const GENESIS = '0'.repeat(64);
export const POINTER = 'spool-decisions';
const KEEP = 1000;

/** The hash of one entry. The Verify page recomputes this in the browser, so keep the format simple. */
export function entryHash(e) {
  return createHash('sha256').update(`${e.prev}|${e.n}|${e.t}|${e.input}|${e.allow ? 1 : 0}|${e.by}`).digest('hex');
}

export class DecisionLog {
  constructor(catalog) {
    this.catalog = catalog;
    if (!catalog.decisions) catalog.decisions = { n: 0, head: GENESIS, entries: [] };
    this.published = null; // { ref, n, head, at } of the newest copy on TapeRelay
  }

  get state() { return this.catalog.decisions; }

  /** Record a decision: { input (0..255), allow, onChain }. Returns the entry, which doubles as the receipt. */
  add({ input, allow, onChain }) {
    const s = this.state;
    const e = { n: s.n + 1, t: Date.now(), input, allow: !!allow, by: onChain ? 'circuit' : 'gateway', prev: s.head };
    e.h = entryHash(e);
    s.n = e.n; s.head = e.h;
    s.entries.push(e);
    if (s.entries.length > KEEP) s.entries.splice(0, s.entries.length - KEEP);
    return e;
  }

  /** The public view: newest entries first in time order, plus where the rule lives on X Layer. */
  view({ after = 0, limit = KEEP } = {}) {
    const s = this.state;
    const entries = s.entries.filter((e) => e.n > after).slice(-limit);
    return { n: s.n, head: s.head, first: s.entries[0]?.n ?? null, entries, onTapeRelay: this.published };
  }
}
