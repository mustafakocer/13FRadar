// How far the site's numbers can be trusted, in counts a reader can repeat.
//
// Written nightly by scripts/build-accuracy.mjs to
// client/public/data-accuracy.json; shown on /accuracy, and one line of it on
// every fund page (proofFor). Two measurements, kept apart because they prove
// different things:
//
//   gurus     every line of the latest book of each tracked fund — shares,
//             value, weight — against the SEC information table, read by a
//             second parser that shares no code with the site's
//             (scripts/reconcile-edgar.mjs). Proves our reading.
//   universe  each fund's total against the total the fund itself declares on
//             its summary page. Covers every filer, line by line none. A gap
//             is a filer's own error or ours; the ones looked at are listed
//             with their reason, the rest are said to be under review.
//
// Pure: no files, no clock.
import { totalDeviations } from './universeAudit.js';

const pad = (cik) => String(cik || '').replace(/\D/g, '').padStart(10, '0');

// What a stored check was made on. A new filing, an amendment, a changed
// total or a changed way of checking makes it due again.
export const CHECK_VERSION = 2;
export const signature = (e) => [CHECK_VERSION, e.acc, ...(e.amendments || []).map((a) => a.acc), e.count, Math.round(e.aum)].join('|');

// Re-read even an unchanged filing after this many days: our own code moves.
export const RECHECK_DAYS = 30;
export function isDue(entry, stored, today) {
  if (!stored || stored.sig !== signature(entry) || !stored.ok) return true;
  return (Date.parse(today) - Date.parse(stored.checkedAt)) / 86400000 >= RECHECK_DAYS;
}

// One reconcile() result → the row kept.
export function guruRow(entry, r, today) {
  return {
    sig: signature(entry),
    acc: entry.acc,
    reportDate: entry.reportDate,
    checkedAt: today,
    ok: r.ok,
    lines: r.lines.checked,
    bad: r.lines.bad,
    total: Math.round(r.total.book),
    // null: the filer gave no total, or the unit differs; false: their own gap
    cover: r.coverOk,
    ...(r.amendments?.length ? { amendments: r.amendments.length } : {}),
  };
}

export function universeAccuracy(rows, { quarter, flags = {}, reviewed = [] } = {}) {
  const current = rows.filter((r) => !r.misfiled && r.aum > 0 && r.reportDate >= quarter);
  const compared = current.filter((r) => r.declared > 0);
  const within = (t) => compared.length - totalDeviations(compared, { quarter, tolerance: t }).length;
  const off = totalDeviations(compared, { quarter });
  const closed = new Set(reviewed.map((d) => `${pad(d.cik)}|${d.acc}`));
  const kindOf = (d) => {
    const f = flags[d.cik];
    if (f && f.acc === d.acc && f.kind !== 'review') return f.kind;
    return closed.has(`${d.cik}|${d.acc}`) ? 'small-gap' : 'review';
  };
  const byKind = {};
  for (const d of off) byKind[kindOf(d)] = (byKind[kindOf(d)] || 0) + 1;
  return {
    filers: rows.length,
    current: current.length,
    older: rows.filter((r) => !(r.reportDate >= quarter)).length,
    misfiled: rows.filter((r) => r.misfiled).length,
    compared: compared.length,
    noTotal: current.length - compared.length,
    exact: within(0.0001),
    within1: compared.length - off.length,
    off: off.length,
    byKind,
    value: Math.round(current.reduce((s, r) => s + r.aum, 0)),
    offValue: Math.round(off.reduce((s, r) => s + r.aum, 0)),
    // the open ones first, the largest first: what a reader should not lean on
    list: off
      .map((d) => ({ cik: d.cik, name: d.name, acc: d.acc, aum: d.aum, declared: d.declared, diffPct: d.diffPct, kind: kindOf(d) }))
      .sort((a, b) => (a.kind === 'review' ? 0 : 1) - (b.kind === 'review' ? 0 : 1) || b.aum - a.aum),
  };
}

export function guruSummary(byCik) {
  const rows = Object.values(byCik);
  const read = rows.filter((r) => !r.error);
  return {
    funds: rows.length,
    checked: read.length,
    ok: read.filter((r) => r.ok).length,
    lines: read.reduce((s, r) => s + r.lines, 0),
    bad: read.reduce((s, r) => s + r.bad, 0),
    unread: rows.length - read.length,
    oldestCheck: read.map((r) => r.checkedAt).sort()[0] || null,
  };
}

// What a fund page may say about the filing it shows, or null.
//   { kind: 'lines', … }  the book was compared line by line and matches
//   { kind: 'total', … }  the total was compared with the filer's own
// A check of another filing, or one that failed, says nothing here: a failure
// is an alarm and a badge (fund-flags.json), not a claim.
export function proofFor({ cik, acc, accuracy = null, row = null }) {
  const g = accuracy?.gurus?.byCik?.[pad(cik)];
  if (g && g.acc === acc && g.ok && !g.error) return { kind: 'lines', acc, lines: g.lines, total: g.total, cover: g.cover, checkedAt: g.checkedAt };
  if (row && row.acc === acc && row.declared > 0 && !row.misfiled && row.aum > 0) {
    if (!totalDeviations([row]).length) return { kind: 'total', acc, total: row.aum, positions: row.positions, checkedAt: accuracy?.updatedAt?.slice(0, 10) || null };
  }
  return null;
}
