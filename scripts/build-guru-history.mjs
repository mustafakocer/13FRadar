// Precomputes 10 years of quarterly history for the curated gurus so the
// site can show "time held", quarterly history and guru × ticker trade
// history without touching EDGAR per request.
//
//   node scripts/build-guru-history.mjs            (daily, via consensus.yml)
//   GURU_HISTORY_QUARTERS=8 node scripts/…           (shorter look-back)
//   GURU_HISTORY_FORCE=1 node scripts/…              (rebuild every guru, every quarter)
//   GURU_HISTORY_CIKS=a,b node scripts/…             (only these)
//   GURU_HISTORY_DRY=1 node scripts/…                (plan only: requests, cache hits, minutes)
//   GURU_HISTORY_INCREMENTAL=0 node scripts/…        (on a changed fingerprint read every quarter)
//
// Output: api/_data/guru-history.json (see api/_lib/history.js for the shape).
// Share counts are split-adjusted with api/_data/splits.json when present:
// each position records the splits its rows carry (`splitsApplied`) and a
// run applies only the missing ones, so a split that lands after a quarter
// was stored still reaches it and nothing is adjusted twice. Spin-off price
// factors in that table are never applied (history.js isShareSplit).
//
// Each quarter row also keeps `putCallValue` (the PUT/CALL lines' notional,
// which `aum` includes) and `optionLines`, so the AUM chart and the flow
// estimate can use the equity book the positions describe.
//
// Every quarter is an effective snapshot: the 13F-HR for the period with its
// 13F-HR/A amendments applied (api/_lib/amendments.js). A quarter row says
// when that happened (`amended: [{acc, filed, type}]`). Turnover is the one
// definition in api/_lib/turnover.js, and "time held" runs over tickers so a
// CUSIP change inside a position is not a sale and a repurchase.
//
// Cost. A guru is forty periods, each a directory listing and an info
// table (an amendment adds a listing, a table and a cover page). Three
// things keep that off EDGAR:
//   · the fingerprint: when EDGAR lists exactly the documents the stored
//     history was built from, nothing is read (api/_lib/historyPlan.js);
//   · incremental: when it lists a new filing, only the changed periods
//     (plus the one before, for turnover) are read and the other quarter
//     rows are kept;
//   · the disk cache (api/_lib/edgarCache.js, restored by the Action): a
//     document read once is never fetched again, so even a forced full
//     walk costs no more than what the cache does not yet hold.
// The dry run prints the plan before a request is made.
import fs from 'node:fs';
import path from 'node:path';
import { getSubmissionsBack, list13F, getEffectiveHoldings, edgarStats } from '../api/_lib/sec.js';
import { cacheHas, cacheEnabled } from '../api/_lib/edgarCache.js';
import { planRebuild, estimateRequests, estimateSeconds } from '../api/_lib/historyPlan.js';
import { mapLimit } from '../api/_lib/mapLimit.js';
import { mapCusipsToTickers } from '../api/_lib/figi.js';
import { persist as persistMaster, stats as masterStats, tickerFor } from '../api/_lib/securityMaster.js';
import { historyPanel, GURUS } from '../api/_lib/gurus.js';
import { applySuccessors } from '../api/_lib/successorHistory.js';
import { topRankedCusips, reconcileSplits, splitKey, isShareSplit } from '../api/_lib/history.js';
import { splitAdjustPrev, loadSplits } from '../api/_lib/splitAdjust.js';
import { renamePositions, restateQuarters, mergeSameTicker, restateHeld, restateWeights } from '../api/_lib/reticker.js';
import { optionNotional, weightBase } from '../api/_lib/bookWeights.js';
import { turnover, turnoverOutliers, TURNOVER_OUTLIER } from '../api/_lib/turnover.js';

const QUARTERS = Number(process.env.GURU_HISTORY_QUARTERS || 40);
// keep a position only if it ranked in some quarter's top N by value —
// the quant shops file 10–20k names a quarter and nothing on the site
// looks past the top holdings
const TOP = Number(process.env.GURU_HISTORY_TOP || 100);
const RPS = Math.max(1, Number(process.env.SEC_RPS) || 6);
const root = process.cwd();
const OUT = process.env.GURU_HISTORY_OUT || path.join(root, 'api', '_data', 'guru-history.json');
// the table plus the splits it lacks and the filings show (splitAdjust.js):
// one accessor, so the history and the quarter-over-quarter readers agree
const splits = loadSplits();

// The splits a stored position's rows carry. Files written before
// `splitsApplied` existed only say `splitAdjusted: true`, meaning "every split
// in the table when the rows were adjusted" — the closest reading is the
// table's current share splits.
const storedApplied = (e) =>
  e.splitsApplied || (e.splitAdjusted && e.ticker ? (loadSplits({ inferred: false })[e.ticker] || []).filter((s) => isShareSplit(s.ratio)).map(splitKey) : null);

// Bring one position's rows to today's shares: fresh rows get every split
// after their date, stored rows only the splits they do not carry yet.
function applySplits(e, fresh) {
  const { series, applied } = reconcileSplits(e.series, storedApplied(e), e.ticker ? splits[e.ticker] || [] : [], fresh);
  e.series = series;
  if (applied.length) {
    e.splitsApplied = applied;
    e.splitAdjusted = true;
  } else {
    delete e.splitsApplied;
    delete e.splitAdjusted;
  }
}

const gurus = new Map();
// Market makers and multi-strats file thousands of names a quarter; forty of
// those info tables each would cost more CI than the rest of the job put
// together, so the registry opts them out (`history: false`, gurus.js).
// Closed funds stay in: their history is exactly what their page shows.
for (const m of historyPanel()) gurus.set(m.cik, m.name);
const only = process.env.GURU_HISTORY_CIKS ? new Set(process.env.GURU_HISTORY_CIKS.split(',')) : null;
const FORCE = process.env.GURU_HISTORY_FORCE === '1';
const DRY = process.env.GURU_HISTORY_DRY === '1';
const INCREMENTAL = process.env.GURU_HISTORY_INCREMENTAL !== '0';

// Previous run, so a guru whose EDGAR fetch fails today keeps yesterday's
// history instead of vanishing from the site. Carried-over entries are
// reported at the end; a run that refreshes nothing exits non-zero.
let previous = {};
try {
  const file = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  // a successor's stored entry is merged with its predecessor's; its EDGAR
  // reads are planned on what the filer itself filed (api/_lib/successorHistory.js)
  previous = { ...(file.gurus || {}), ...(file.own || {}) };
} catch {
  /* first run */
}

// A symbol corrected since the rows were stored (cusipCorrections.js): the
// stored entries are re-pointed, and the quarters that read the wrong name as
// a trade restated, before anything is planned on them. A holding the wrong
// name had closed kept only its last twelve rows; where the filer still holds
// it, the whole history is read again (from the disk cache, normally). That
// need is written on the entry: a night whose read fails carries the entry
// over, already renamed, and the next one still has to know. A completed
// full walk writes a new entry, without the mark.
const renamed = new Set();
const reread = new Set();
for (const [cik, g] of Object.entries(previous)) {
  if (g.reread) reread.add(cik);
  const was = renamePositions(g);
  if (!was.size) continue;
  renamed.add(cik);
  const n = restateQuarters(g, was);
  const open = new Set(Object.values(g.positions).filter((e) => e.heldQuarters > 0 && e.ticker).map((e) => e.ticker));
  if ([...was.keys()].some((c) => !(g.positions[c].heldQuarters > 0) && open.has(g.positions[c].ticker))) reread.add(cik);
  if (reread.has(cik)) g.reread = true;
  console.log(`${g.name}: ${[...was].map(([c, t]) => `${t || c} → ${tickerFor(c)}`).join(', ')}; ${n} quarters restated${reread.has(cik) ? ', history read again' : ''}`);
}

const out = { updatedAt: new Date().toISOString(), quarters: QUARTERS, gurus: {} };
const allCusips = new Set();
const carried = [];
const reused = [];
const failed = [];
const incremental = [];
const carryOver = (cik, name, why) => {
  if (previous[cik]) {
    out.gurus[cik] = previous[cik];
    carried.push(name);
    console.warn(`${name}: ${why} — keeping the previous run's history`);
  } else {
    failed.push(name);
    console.warn(`${name}: ${why} — no previous history to keep`);
  }
};

// The position rows of the stored quarters a plan keeps, and the quarter
// rows themselves, so a partial walk merges onto them.
function keptFromPrevious(prev, keep) {
  const dates = new Set(keep);
  const quarters = (prev?.quarters || []).filter((q) => dates.has(q.reportDate));
  const positions = {};
  for (const [cusip, e] of Object.entries(prev?.positions || {})) {
    const series = (e.series || []).filter((r) => dates.has(r[0]));
    if (!series.length) continue;
    positions[cusip] = { issuer: e.issuer, series, splitsApplied: storedApplied(e), keptTicker: e.ticker || null, ...(e.formerCusips ? { formerCusips: e.formerCusips } : {}) };
  }
  return { quarters, positions };
}

const started = Date.now();
let tablesRead = 0;
const dry = { gurus: 0, full: 0, incremental: 0, reuse: 0, docs: 0, requests: 0, hits: 0 };
for (const [cik, name] of gurus) {
  if (only && !only.has(cik)) continue;
  let filings;
  try {
    // one entry per period, newest period first; oldest → newest for the walk
    filings = list13F(await getSubmissionsBack(cik, QUARTERS)).slice(0, QUARTERS).reverse();
  } catch (e) {
    carryOver(cik, name, `submissions failed (${e.message})`);
    continue;
  }
  const plan = planRebuild(previous[cik], filings, { force: FORCE || reread.has(cik), incremental: INCREMENTAL });
  if (DRY) {
    const est = estimateRequests(cik, plan, cacheHas);
    dry.gurus++;
    dry[plan.mode]++;
    dry.docs += est.docs;
    dry.requests += est.requests;
    dry.hits += est.hits;
    console.log(`${name.padEnd(48)} ${plan.mode.padEnd(11)} ${String(plan.fetch.length).padStart(2)} periods · ${String(est.docs).padStart(3)} docs · ${String(est.hits).padStart(3)} cached · ${String(est.requests).padStart(3)} requests`);
    continue;
  }
  if (plan.mode === 'reuse') {
    out.gurus[cik] = previous[cik];
    reused.push(name);
    console.log(`${name}: no new document since the last build — reusing ${filings.length} quarters`);
    continue;
  }

  const snaps = (
    await mapLimit(plan.fetch, 3, async (f) => {
      try {
        const { aum, positions, amendments, unitFix } = await getEffectiveHoldings(cik, f);
        tablesRead += 1 + (f.amendments?.length || 0);
        const options = positions.filter((p) => p.putCall);
        return {
          f,
          aum,
          putCallValue: optionNotional(options),
          putValue: optionNotional(options.filter((p) => /put/i.test(p.putCall))),
          optionLines: options.length,
          positions: positions.filter((p) => !p.putCall),
          amendments: amendments || [],
          unitFix: unitFix || null,
        };
      } catch (e) {
        console.warn(`${name} ${f.acc}: ${e.message}`);
        return null;
      }
    })
  ).filter(Boolean);
  // a partial fetch (rate-limited mid-way) would understate "time held" and
  // turnover, so only a complete read of the plan replaces the stored history
  if (snaps.length < plan.fetch.length) {
    carryOver(cik, name, `${plan.fetch.length - snaps.length} of ${plan.fetch.length} filings failed`);
    continue;
  }
  if (!snaps.length) {
    carryOver(cik, name, 'no 13F filings');
    continue;
  }

  // Resolve this guru's identifiers into the security master before the
  // arithmetic: turnover and "time held" are keyed by ticker where one is
  // known, so a CUSIP change under a position is neither a sale nor a
  // break in the holding streak.
  const names = {};
  for (const s of snaps) for (const p of s.positions) if (!names[p.cusip]) names[p.cusip] = p.issuer;
  await mapCusipsToTickers(Object.keys(names), { maxLive: Number(process.env.GURU_HISTORY_FIGI_BUDGET || 200), names });
  const idOf = (p) => tickerFor(p.cusip) || String(p.cusip || '').toUpperCase();

  // start from the stored quarters the plan keeps (none on a full walk)
  const kept = keptFromPrevious(previous[cik], plan.keep);
  const positions = kept.positions;
  const quarters = [...kept.quarters];
  const fresh = new Set(); // report dates computed this run (split-adjusted below)
  let prev = null;
  for (const s of snaps) {
    if (plan.recompute.has(s.f.reportDate)) {
      // turnover compares share counts, so the previous book goes into this
      // quarter's shares first: a 4-for-1 between the two reports is not
      // 300% more stock bought (Altimeter NVDA 2024Q2 read 25.9% for 13.3%)
      const before = prev ? splitAdjustPrev(prev, prev.f.reportDate, s.f.reportDate, { tickerOf: tickerFor, splits }) : null;
      // against the shares' value on both sides (turnover.js)
      const shares = (x) => x && { ...x, aum: weightBase(x.aum, x.putCallValue) };
      const t = turnover(shares(before), shares(s), { idOf });
      quarters.push({
        reportDate: s.f.reportDate,
        filed: s.f.filingDate,
        acc: s.f.acc,
        aum: Math.round(s.aum),
        putCallValue: Math.round(s.putCallValue),
        putValue: Math.round(s.putValue),
        optionLines: s.optionLines,
        count: s.positions.length,
        turnover: t.turnover,
        // read once by scripts/repair-guru-history.mjs: this figure already
        // compares split-adjusted share counts
        turnoverBasis: 'split-adjusted',
        // measured against the shares' value, options apart
        turnoverBase: 'shares',
        newCount: prev ? t.newCount : null,
        exitCount: prev ? t.exitCount : null,
        addCount: prev ? t.addCount : null,
        reduceCount: prev ? t.reduceCount : null,
        top10: s.positions.slice(0, 10).map((p) => p.cusip),
        // filed in the wrong unit and rescaled on read: the mark goes on the row,
        // or a full walk wipes the filing off unit-corrections.json
        ...(s.unitFix?.factor ? { unitFix: s.unitFix } : {}),
        ...(s.amendments.length
          ? { amended: s.amendments.map((a) => ({ acc: a.acc, filed: a.filingDate, type: a.type, positions: a.positions })) }
          : {}),
      });
      fresh.add(s.f.reportDate);
      for (const p of s.positions) {
        const e = positions[p.cusip] || { issuer: p.issuer, series: [] };
        e.issuer = p.issuer;
        e.series.push([s.f.reportDate, Math.round(p.shares), Math.round(p.value), Number(p.weight.toFixed(3))]);
        positions[p.cusip] = e;
      }
    }
    prev = s;
  }
  quarters.sort((a, b) => (a.reportDate < b.reportDate ? -1 : 1));
  for (const e of Object.values(positions)) e.series.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const keep = topRankedCusips(positions, TOP);
  for (const c of Object.keys(positions)) {
    if (keep.has(c)) allCusips.add(c);
    else delete positions[c];
  }
  out.gurus[cik] = { name, fp: plan.fp, quarters, positions, fresh };
  if (plan.mode === 'incremental') incremental.push(name);
  console.log(
    `${name}: ${plan.mode}, ${plan.fetch.length} of ${quarters.length} quarters read, ${Object.keys(positions).length} securities${quarters.some((q) => q.amended) ? `, ${quarters.filter((q) => q.amended).length} with amendments applied` : ''}`
  );
  const odd = turnoverOutliers(quarters);
  if (odd.length) console.warn(`${name}: turnover above ${TURNOVER_OUTLIER}% in ${odd.map((q) => `${q.reportDate} (${q.turnover}%)`).join(', ')} — check the snapshot for that period`);
}

if (DRY) {
  const seconds = estimateSeconds(dry.requests, RPS, dry.gurus);
  console.log(
    `\n[dry run] ${dry.gurus} gurus: ${dry.reuse} reused, ${dry.incremental} incremental, ${dry.full} full · ${dry.docs} documents, ${dry.hits} already cached (${dry.docs ? Math.round((dry.hits / dry.docs) * 100) : 0}%), ${dry.requests} EDGAR requests` +
      `\n[dry run] at ${RPS} req/s ≈ ${Math.round(seconds / 60)} min${cacheEnabled() ? '' : ' (disk cache disabled: EDGAR_CACHE_DIR is empty)'}`
  );
  process.exit(0);
}

// tickers from the security master (resolved above, per guru), then time
// held over the ticker — a CUSIP that changed under a position (a split, a
// reorganisation) keeps its holding streak — and split adjustment
const tickers = await mapCusipsToTickers([...allCusips], { maxLive: 0 });
for (const [cik, g] of Object.entries(out.gurus)) {
  if (g === previous[cik]) {
    // carried over or reused: already mapped, but a split splits.json gained
    // since still has to reach the stored rows
    for (const e of Object.values(g.positions || {})) applySplits(e, new Set());
    if (mergeSameTicker(g) || renamed.has(cik)) restateHeld(g);
    restateWeights(g);
    continue;
  }
  const fresh = g.fresh || new Set();
  delete g.fresh;
  const dates = g.quarters.map((q) => q.reportDate);
  // the security id per quarter: ticker when known, else the CUSIP itself
  const idOf = (cusip, e) => e.ticker || cusip;
  const heldById = new Map(); // id → Set(reportDate)
  for (const [cusip, e] of Object.entries(g.positions)) {
    e.ticker = tickers[cusip] || e.keptTicker || null;
    delete e.keptTicker;
    const id = idOf(cusip, e);
    const set = heldById.get(id) || new Set();
    for (const r of e.series) set.add(r[0]);
    heldById.set(id, set);
  }
  for (const [cusip, e] of Object.entries(g.positions)) {
    const have = heldById.get(idOf(cusip, e));
    let held = 0;
    for (let i = dates.length - 1; i >= 0 && have.has(dates[i]); i--) held++;
    e.heldQuarters = held;
    e.firstSeen = [...have].sort()[0] || e.series[0][0];
    applySplits(e, fresh);
    // keep the file small: full series only for the last 12 quarters unless
    // the position is still held (its whole history feeds the pair page)
    if (e.heldQuarters === 0) e.series = e.series.slice(-12);
  }
  for (const q of g.quarters) q.top10 = q.top10.map((c) => tickers[c] || c);
  mergeSameTicker(g);
  restateWeights(g);
}

// Reused entries are the normal state between filing seasons, so only a run
// that fetched nothing AND reused nothing means EDGAR was unreachable.
const refreshed = Object.keys(out.gurus).length - carried.length - reused.length;
if (!refreshed && !reused.length && Object.keys(previous).length) {
  console.error('guru-history.json: nothing refreshed (EDGAR unreachable?) — keeping the existing file untouched');
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
// one book per manager across a change of filer (Ackman, Einhorn)
fs.writeFileSync(OUT, JSON.stringify(applySuccessors(out, GURUS)));
persistMaster();
{
  const ms = masterStats();
  const noTicker = Object.values(out.gurus).reduce((n, g) => n + Object.values(g.positions).filter((e) => !e.ticker).length, 0);
  console.log(`security master: ${ms.resolved} resolved, ${ms.unresolved} unresolved; ${noTicker} stored positions without a ticker`);
}
const es = edgarStats();
console.log(
  `guru-history.json: ${Object.keys(out.gurus).length} gurus (${refreshed} refreshed — ${incremental.length} incremental, ${reused.length} unchanged, ${carried.length} carried over, ${failed.length} missing), ${tablesRead} tables read in ${Math.round((Date.now() - started) / 1000)}s, ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`
);
console.log(
  `EDGAR: ${es.requests} requests, ${es.rateLimited} rate-limit answers, ${es.retries} retries, final rate ${es.rate.toFixed(1)}/s (ceiling ${es.max}); cache ${es.cache.hits} hits / ${es.cache.misses} misses${es.cache.hitRate != null ? ` (${Math.round(es.cache.hitRate * 100)}%)` : ''}, ${es.cache.writes} written, ${es.cache.files} files ${(es.cache.bytes / 1e6).toFixed(0)} MB${es.cache.dir ? ` in ${es.cache.dir}` : ' (cache disabled)'}`
);
if (carried.length) console.warn(`carried over: ${carried.join(', ')}`);
if (failed.length) console.warn(`missing: ${failed.join(', ')}`);
