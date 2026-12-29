// Stored history rows whose security was named wrong the night they were
// written (cusipCorrections.js), re-pointed at the right ticker — and the
// numbers that followed from the wrong name corrected with them.
//
// The nightly history build reuses a filer's stored quarters until it files
// again, so a corrected symbol would otherwise reach the page only with the
// next filing. A position held through a change of CUSIP was stored as one
// security closed and another opened: turnover counted the whole stake twice
// and the quarter's "new" and "exited" each had one too many. The books are
// not all stored (the largest filers keep their top names only), but the
// difference needs only the lines that were renamed: everything else is the
// same on both sides and cancels.
//
// Pure over one guru entry; mutates it and says whether anything changed.
import { turnover } from './turnover.js';
import { weightBase } from './bookWeights.js';
import { correctedTicker } from './cusipCorrections.js';

const rowAt = (e, d) => (e.series || []).find((r) => r[0] === d);

// 1. the names. Returns Map(cusip → the ticker it was stored under).
export function renamePositions(g, { correctionOf = correctedTicker } = {}) {
  const was = new Map();
  for (const [cusip, e] of Object.entries(g?.positions || {})) {
    const t = correctionOf(cusip);
    if (t === undefined || t === (e.ticker || null)) continue;
    was.set(cusip, e.ticker || null);
    e.ticker = t;
  }
  if (!was.size) return was;
  // the stored top ten names a line by its symbol; two lines can have shared
  // the wrong one, so the quarter's own rows say which of them it was
  for (const [cusip, old] of was) {
    if (!old) continue;
    const e = g.positions[cusip];
    const others = Object.entries(g.positions).filter(([c, x]) => c !== cusip && x.ticker === old);
    for (const q of g.quarters || []) {
      if (!rowAt(e, q.reportDate) || others.some(([, x]) => rowAt(x, q.reportDate))) continue;
      q.top10 = (q.top10 || []).map((x) => (x === old ? e.ticker || cusip : x));
    }
  }
  return was;
}

// 2. the quarters: turnover, new and exited counts, by the difference the
// new names make. Call after the split adjustment of the renamed rows.
export function restateQuarters(g, was) {
  if (!was?.size) return 0;
  const oldId = (c, e) => (was.has(c) ? was.get(c) || c : e.ticker || c);
  const newId = (c, e) => e.ticker || c;
  // every line that shares an identity, old or new, with a renamed one
  const ids = new Set([...was.keys()].flatMap((c) => [oldId(c, g.positions[c]), newId(c, g.positions[c])]));
  const lines = Object.entries(g.positions).filter(([c, e]) => ids.has(oldId(c, e)) || ids.has(newId(c, e)));
  const book = (q, idOf) => ({
    aum: weightBase(q.aum, q.putCallValue),
    positions: lines.flatMap(([c, e]) => {
      const r = rowAt(e, q.reportDate);
      return r ? [{ cusip: c, id: idOf(c, e), shares: r[1], value: r[2] }] : [];
    }),
  });
  const diff = (p, q, idOf) => turnover(book(p, idOf), book(q, idOf), { idOf: (x) => x.id });
  let changed = 0;
  for (let i = 1; i < g.quarters.length; i++) {
    const q = g.quarters[i];
    const p = g.quarters[i - 1];
    if (!Number.isFinite(q.turnover)) continue;
    const a = diff(p, q, oldId);
    const b = diff(p, q, newId);
    const base = (q.turnoverBase === 'shares' ? weightBase(p.aum, p.putCallValue) + weightBase(q.aum, q.putCallValue) : p.aum + q.aum) / 2;
    const traded = b.traded - a.traded;
    if (!(base > 0) || (Math.abs(traded) < 0.5 && b.newCount === a.newCount && b.exitCount === a.exitCount)) continue;
    q.turnover = Math.max(0, Number((q.turnover + (traded / base) * 100).toFixed(2)));
    for (const k of ['newCount', 'exitCount', 'addCount', 'reduceCount']) if (Number.isFinite(q[k])) q[k] = Math.max(0, q[k] + b[k] - a[k]);
    changed++;
  }
  return changed;
}

// 3. one entry per security. Two CUSIPs of one ticker are one holding on
// every page, but a reader that looks a ticker up in the stored positions
// finds the first of them: the guru × ticker page stopped at the quarter the
// CUSIP changed. The entry stays under the CUSIP the filer reports now.
export function mergeSameTicker(g) {
  const by = new Map();
  for (const [cusip, e] of Object.entries(g?.positions || {})) {
    if (!e.ticker) continue;
    if (!by.has(e.ticker)) by.set(e.ticker, []);
    by.get(e.ticker).push([cusip, e]);
  }
  let merged = 0;
  const word = (e) => String(e.issuer || '').toUpperCase().replace(/[^A-Z ]/g, '').trim().split(/\s+/)[0];
  for (const group of by.values()) {
    if (group.length < 2) continue;
    const last = ([, e]) => e.series.at(-1);
    // newest report first, then the larger line of it
    group.sort((a, b) => (last(a)[0] === last(b)[0] ? last(b)[2] - last(a)[2] : last(a)[0] < last(b)[0] ? 1 : -1));
    const [, main] = group[0];
    const rows = new Map(main.series.map((r) => [r[0], [...r]]));
    for (const [cusip, e] of group.slice(1)) {
      // two companies held side by side under one symbol are a wrong mapping,
      // not a change of number: left apart, for the audit to name
      if (word(e) !== word(main) && e.series.some((r) => rows.has(r[0]))) continue;
      for (const r of e.series) {
        const x = rows.get(r[0]);
        rows.set(r[0], x ? [r[0], x[1] + r[1], x[2] + r[2], Number(((x[3] || 0) + (r[3] || 0)).toFixed(3))] : [...r]);
      }
      main.formerCusips = [...new Set([...(main.formerCusips || []), cusip, ...(e.formerCusips || [])])];
      delete g.positions[cusip];
      merged++;
    }
    main.series = [...rows.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
  return merged;
}

// "Time held", over tickers, up to and including the latest quarter.
export function restateHeld(g) {
  const dates = (g.quarters || []).map((q) => q.reportDate);
  const idOf = (c, e) => e.ticker || c;
  const have = new Map();
  for (const [c, e] of Object.entries(g.positions || {})) {
    const s = have.get(idOf(c, e)) || new Set();
    for (const r of e.series) s.add(r[0]);
    have.set(idOf(c, e), s);
  }
  for (const [c, e] of Object.entries(g.positions || {})) {
    const s = have.get(idOf(c, e));
    let held = 0;
    for (let i = dates.length - 1; i >= 0 && s.has(dates[i]); i--) held++;
    e.heldQuarters = held;
    // a closed position keeps its last twelve rows only: its first date is
    // remembered from when the whole series was read
    const first = [...s].sort()[0] || null;
    if (!e.firstSeen || (first && first < e.firstSeen)) e.firstSeen = first;
  }
}

// Weights on the shares' value (bookWeights.js) for every quarter that says
// what its options were; the others keep the weight they were stored with.
export function restateWeights(g) {
  const base = new Map((g.quarters || []).filter((q) => Number.isFinite(q.putCallValue)).map((q) => [q.reportDate, weightBase(q.aum, q.putCallValue)]));
  for (const e of Object.values(g.positions || {})) for (const r of e.series) if (base.get(r[0]) > 0) r[3] = Number(((r[2] / base.get(r[0])) * 100).toFixed(3));
}
