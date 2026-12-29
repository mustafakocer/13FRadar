import { fetchReportingManagers, getSubmissions, list13F, padCik } from '../_lib/sec.js';
import { filingStatus, listNotices } from '../_lib/filingStatus.js';
import { slugForCik, filerPath } from '../_lib/slugs.js';
import { guruHistory } from '../_lib/history.js';
import { latestHoldingsTable } from '../_lib/latestHoldings.js';
import { createRequire } from 'node:module';
import { reportIndex } from './report.js';
import { guruStockTable } from '../_lib/guruStocks.js';
import { misfiledAmong, misfiledMark, pageFiling } from '../_lib/misfiledBooks.js';
import { proofFor } from '../_lib/accuracy.js';
import { guruByCik, lineage } from '../_lib/gurus.js';
import { notesFor } from '../_lib/filingNotes.js';

const require = createRequire(import.meta.url);
// the manager's quarter-over-quarter card from the daily consensus build
// (curated gurus only) — feeds the answer box's "biggest move"
function updateCard(cik) {
  try {
    const c = require('../../client/public/consensus.json');
    return (c.updates || []).find((u) => u.cik === cik) || null;
  } catch {
    return null;
  }
}

// Each path is written out in its own require(): the bundler traces literals
// only, and a file it did not see is simply missing in production.
const load = (read) => {
  try {
    return read();
  } catch {
    return null;
  }
};
// How the numbers of the filing the page opens on were checked against SEC
// (api/_lib/accuracy.js), or null when there is nothing to claim.
let universeRows = null;
function proof(cik, acc) {
  universeRows ||= new Map((load(() => require('../../client/public/universe.json'))?.rows || []).map((r) => [r.cik, r]));
  return proofFor({ cik, acc, accuracy: load(() => require('../../client/public/data-accuracy.json')), row: universeRows.get(padCik(cik)) || null });
}

// What the committed data knows about a filer when EDGAR cannot be read: the
// nightly history's quarters (curated funds) or the universe build's latest
// filing. The page then renders from the snapshot it has instead of a 502 —
// the same day EDGAR throttles the region is the day readers come to look.
function offline(cik) {
  const id = padCik(cik);
  const g = guruHistory(id);
  if (g?.quarters?.length) {
    const filings = [...g.quarters].reverse().map((q) => ({
      acc: q.acc,
      form: '13F-HR',
      filingDate: q.filed,
      reportDate: q.reportDate,
      amended: Boolean(q.amended),
      amendments: q.amended || [],
    }));
    return { name: g.name, filings };
  }
  const e = latestHoldingsTable()?.byCik?.[id];
  if (e?.acc) {
    return {
      name: slugForCik(id)?.name || null,
      filings: [{ acc: e.acc, form: '13F-HR', filingDate: e.filed, reportDate: e.reportDate || null, amended: Boolean(e.amended), amendments: e.amendments || [] }],
    };
  }
  return null;
}

function related(cik) {
  const l = lineage(cik);
  if (!l) return null;
  const link = (g, period) => (g ? { name: g.name, path: filerPath(g.cik), period } : null);
  return { from: link(l.from, l.from?.activeTo), to: link(l.to, l.to?.activeFrom) };
}

export default async function handler(req, res) {
  const cik = String(req.query.cik || '').replace(/\D/g, '');
  if (!cik) return res.status(400).json({ error: 'Missing CIK' });
  let sub = null;
  let filings;
  let source = 'edgar';
  try {
    sub = await getSubmissions(cik);
    // one entry per period of report, newest first, amendments attached —
    // never a 13F-HR/A shown as a quarter of its own
    filings = list13F(sub);
  } catch (err) {
    const fallback = offline(cik);
    if (!fallback) return res.status(502).json({ error: String(err.message || err) });
    console.warn(`manager ${cik}: EDGAR unavailable (${err.message}) — answering from stored data`);
    filings = fallback.filings;
    sub = { name: fallback.name, addresses: {} };
    source = 'stored';
  }
  // the fund's newest book is not the newest it owes: it files notices now
  // (another manager reports its positions) or the deadline went by. Read
  // from EDGAR's own feed only — the stored list cannot tell what is missing.
  const status = source === 'edgar' ? filingStatus({ filings, notices: listNotices(sub) }) : null;
  if (status?.kind === 'notice') {
    status.reportedBy = (await fetchReportingManagers(cik, status.acc)).map((m) => {
      const known = m.cik ? slugForCik(m.cik) : null;
      return { name: m.name, cik: m.cik, path: known ? filerPath(m.cik) : null };
    });
  }
  res.setHeader('Cache-Control', source === 'edgar' ? 's-maxage=1800, stale-while-revalidate=86400' : 's-maxage=300, stale-while-revalidate=3600');
  const entry = slugForCik(cik);
  // the filing that still carries another filer's table; one the filer has
  // restated (correctedBy) is its own book again and is not spoken of
  const misfiled = misfiledAmong(cik, filings);
  // the quarter the page opens on: the newest valid filing (pageFiling)
  const page = pageFiling(cik, filings);
  res.status(200).json({
    cik: padCik(cik),
    name: sub.name || entry?.name || `CIK ${padCik(cik)}`,
    displayName: entry?.kind === 'guru' ? entry.name : sub.name || entry?.name || `CIK ${padCik(cik)}`,
    slug: entry?.slug || null,
    kind: entry?.kind || 'filer',
    path: filerPath(cik),
    update: updateCard(padCik(cik)),
    latestReport: reportIndex()[0] || null,
    // the quarter the consensus is on: the page links the archived report
    // only while it is this quarter's (client/src/lib/reportLink.js)
    consensusQuarter: guruStockTable()?.quarter || null,
    city: sub.addresses?.business?.city || null,
    state: sub.addresses?.business?.stateOrCountry || null,
    source,
    // a filing whose table is another filer's (config/misfiled-books.json)
    misfiled: misfiled ? misfiledMark(misfiled) : null,
    // when the newest filing is misfiled, the earlier valid one shown instead
    defaultAcc: page.acc,
    fallback: page.fallback,
    // null, or why this is not the newest quarter (api/_lib/filingStatus.js)
    status,
    // who runs the fund now, when that is no longer the person in its name
    leadership: guruByCik(cik)?.leadership || null,
    // the filer that carried this book before, or carries it now
    lineage: related(cik),
    proof: proof(cik, page.acc || filings[0]?.acc),
    // the filer's own errors, reviewed (config/filing-notes.json)
    notes: notesFor(cik),
    filings,
  });
}
