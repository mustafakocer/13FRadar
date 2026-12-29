// Is the newest book we can show also the newest the fund owes?
//
// A 13F page opens on the filer's latest 13F-HR. For almost every fund that
// is the quarter just reported. Two cases are not, and both used to be shown
// as if they were — a June portfolio, in December, with no word about it:
//
//   notice    the fund filed a 13F-NT (notice) for a newer quarter: it still
//             manages money, but its positions are now inside ANOTHER
//             manager's 13F, which the notice names. Oaktree after Brookfield
//             bought it (13F-NT 2026-11-17, for 2026-09-30), Pershing Square
//             Capital Management after Pershing Square Inc. took over the
//             reporting (13F-NT 2026-08-14).
//   overdue   the deadline of a newer quarter has passed, with days of grace,
//             and EDGAR holds neither a report nor a notice for it: the fund
//             is late, fell under the $100M threshold, or stopped filing
//             (Cantillon after its 2026-06-30 report). The filings do not say
//             which, so neither do we.
//
// Pure: the submissions feed (or the filing list) and a clock go in.
import { deadlines } from './calendar.js';

// Days past the deadline before a missing report is spoken of. EDGAR posts a
// filing within minutes; the nightly build and a filer's slip of a day or two
// deserve a week.
export const GRACE_DAYS = 7;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// Every 13F-NT (and 13F-NT/A) in a submissions feed, newest period first.
export function listNotices(sub) {
  const r = sub?.filings?.recent;
  if (!r) return [];
  const out = [];
  for (let i = 0; i < (r.form || []).length; i++) {
    if (!String(r.form[i]).startsWith('13F-NT')) continue;
    out.push({ acc: r.accessionNumber[i], form: r.form[i], filingDate: r.filingDate[i], reportDate: r.reportDate[i] });
  }
  return out.sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)) || String(b.filingDate).localeCompare(String(a.filingDate)));
}

// The newest quarter whose deadline, plus the grace, is behind `now`:
// { quarter, quarterEnd, deadline } — the period every filer must have
// reported for by now.
export function dueQuarter(now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const past = deadlines(now).filter((d) => addDays(d.deadline, GRACE_DAYS) < today);
  return past[past.length - 1] || null;
}

// filings: list13F(sub), newest period first. → null when the newest book is
// the one owed, else { kind, period, lastReport, … }.
export function filingStatus({ filings = [], notices = [], now = new Date() } = {}) {
  const lastReport = filings[0]?.reportDate || null;
  if (!lastReport) return null;
  const notice = notices.find((n) => n.reportDate > lastReport);
  if (notice) return { kind: 'notice', period: notice.reportDate, lastReport, acc: notice.acc, filingDate: notice.filingDate };
  const due = dueQuarter(now);
  if (due && lastReport < due.quarterEnd) return { kind: 'overdue', period: due.quarterEnd, lastReport, deadline: due.deadline };
  return null;
}

// The managers a notice says its holdings are reported by. Only the cover
// page's otherManagersInfo block: the summary page's otherManagers2Info (on a
// 13F-HR) lists the opposite relation, managers this filer reports FOR.
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&');
export function parseReportingManagers(xml) {
  const block = /<(?:[\w.-]+:)?otherManagersInfo\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?otherManagersInfo>/i.exec(String(xml || ''));
  if (!block) return [];
  const out = [];
  for (const m of block[1].matchAll(/<(?:[\w.-]+:)?otherManager\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?otherManager>/gi)) {
    const tag = (name) => {
      const v = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([^<]*)<`, 'i').exec(m[1]);
      return v && v[1].trim() ? unescape(v[1].trim()) : null;
    };
    const name = tag('name');
    const cik = tag('cik');
    if (name) out.push({ name, cik: cik ? cik.replace(/\D/g, '').padStart(10, '0') : null, file: tag('form13FFileNumber') });
  }
  return out;
}
