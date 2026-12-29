// What a history rebuild has to fetch, decided before anything is fetched.
//
// A guru's stored history carries, per quarter, the accession it was built
// from and the amendments folded into it. When EDGAR lists a new filing —
// or a new 13F-HR/A for an old period — only the periods whose document
// set changed are read again (plus the one before the earliest change, for
// that quarter's turnover and new/exited counts); every other quarter row
// and its position rows are kept as they are. A stored entry built by the
// old snapshot logic (no `v2|` fingerprint) is read in full: its rows are
// exactly what the rebuild exists to replace.
//
// Pure, so the plan — and the dry run's request count — is testable.

export const FP_VERSION = 'v2';
export const fingerprint = (filings) =>
  `${FP_VERSION}|` + filings.map((f) => `${f.reportDate}:${f.acc}${f.amendments?.length ? `+${f.amendments.map((a) => a.acc).join('+')}` : ''}`).join(',');

// The quarters the portfolio-value chart, the flow estimate and the one-year
// return read; within them every row must say what its options were worth
// (managerHistory.js). The newest row also carries what the filing bought and
// sold in counts, for the filers whose book is stored in part.
export const OPTIONS_WINDOW = 13;
// (absent, not null: a filer's first quarter has nothing to count against)
const lacks = (q, newest) => q.putCallValue === undefined || (q.putCallValue > 0 && Number.isFinite(q.turnover) && q.turnoverBase !== 'shares') || (newest && (q.addCount === undefined || q.putValue === undefined));

const docSet = (acc, amendments = []) => [acc, ...amendments.map((a) => a.acc)].sort().join('+');

// filings: oldest → newest, from list13F. previous: the stored guru entry.
//   { mode: 'reuse' | 'incremental' | 'full',
//     fetch: [filing…]  — periods to read (the changed ones + the one before the earliest change)
//     recompute: Set(reportDate) — periods whose row is computed this run
//     keep: [reportDate…] — periods whose stored row and position rows are kept }
export function planRebuild(previous, filings, { force = false, incremental = true } = {}) {
  const fp = fingerprint(filings);
  const last = filings.slice(-OPTIONS_WINDOW).map((f) => (previous?.quarters || []).find((q) => q.reportDate === f.reportDate));
  const complete = last.every((q, i) => !q || !lacks(q, i === last.length - 1));
  if (!force && previous?.fp === fp && complete) return { mode: 'reuse', fp, fetch: [], recompute: new Set(), keep: filings.map((f) => f.reportDate) };
  const stored = new Map((previous?.quarters || []).map((q) => [q.reportDate, docSet(q.acc, (q.amended || []).map((a) => ({ acc: a.acc })))]));
  const v2 = typeof previous?.fp === 'string' && previous.fp.startsWith(`${FP_VERSION}|`);
  if (force || !incremental || !v2 || !stored.size) {
    return { mode: 'full', fp, fetch: filings, recompute: new Set(filings.map((f) => f.reportDate)), keep: [] };
  }
  const changed = filings.filter((f) => stored.get(f.reportDate) !== docSet(f.acc, f.amendments || []));
  // rows written before the build kept a figure the pages now need: read once
  // more (from the disk cache, normally) and complete from then on
  const rows = new Map((previous.quarters || []).map((q) => [q.reportDate, q]));
  const window = filings.slice(-OPTIONS_WINDOW);
  const incomplete = window.filter((f, i) => rows.has(f.reportDate) && lacks(rows.get(f.reportDate), i === window.length - 1));
  if (!changed.length && !incomplete.length) {
    // the fingerprint moved (a quarter fell out of the window) but every period
    // in it is stored as listed
    return { mode: 'reuse', fp, fetch: [], recompute: new Set(), keep: filings.map((f) => f.reportDate) };
  }
  const changedDates = new Set(changed.map((f) => f.reportDate));
  const redo = new Set([...changed, ...incomplete].map((f) => f.reportDate));
  // the quarter after a changed one is measured against it
  filings.forEach((f, i) => {
    if (i > 0 && changedDates.has(filings[i - 1].reportDate)) redo.add(f.reportDate);
  });
  // every quarter computed needs the one before it, wherever in the window
  // it sits: with two changed periods apart, the later one used to be
  // compared with the earlier one instead of with its own previous quarter
  const fetch = filings.filter((f, i) => redo.has(f.reportDate) || redo.has(filings[i + 1]?.reportDate));
  const keep = filings.map((f) => f.reportDate).filter((d) => !redo.has(d));
  return { mode: 'incremental', fp, fetch, recompute: redo, keep };
}

// How many EDGAR requests a plan costs: a filing is a directory listing and
// an information table; an amendment adds a listing, a table and a cover
// page. `cached(cik, acc, name)` says which documents are already on disk.
export function estimateRequests(cik, plan, cached = () => false) {
  let requests = 0;
  let hits = 0;
  let docs = 0;
  const need = (acc, name) => {
    docs++;
    if (cached(cik, acc, name)) hits++;
    else requests++;
  };
  for (const f of plan.fetch) {
    need(f.acc, 'index.json');
    need(f.acc, 'infotable.xml');
    for (const a of f.amendments || []) {
      need(a.acc, 'index.json');
      need(a.acc, 'infotable.xml');
      need(a.acc, 'primary_doc.xml');
    }
  }
  return { docs, requests, hits };
}

// Seconds a request count takes at a rate, with a little slack for the
// submissions feeds and retries.
export const estimateSeconds = (requests, rps = 6, gurus = 0) => Math.round((requests + gurus) / Math.max(0.5, rps) * 1.15);
