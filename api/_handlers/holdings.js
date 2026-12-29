import { getHoldings, getEffectiveHoldings, getSubmissions, list13F, filingForAcc } from '../_lib/sec.js';
import { mapCusipsToTickers } from '../_lib/figi.js';
import { isPro, noStore } from '../_lib/auth.js';
import { latestHoldings } from '../_lib/latestHoldings.js';
import { cashLikeWeight } from '../_lib/cashLike.js';
import { companyName } from '../_lib/companyNames.js';
import { closeOn } from '../_lib/valueUnits.js';
import { readSeries } from '../_lib/priceStore.js';
import { lacksCorrection } from '../_lib/misfiledBooks.js';
import { FREE_ROWS, parseCusipFilter, topCusips, freeRows, followingFiling } from '../_lib/freeHoldings.js';
import { optionNotional, weightBase, weightOf } from '../_lib/bookWeights.js';
import { tickerFor } from '../_lib/securityMaster.js';
import { splitAdjustPrev } from '../_lib/splitAdjust.js';
import { guruHistory } from '../_lib/history.js';
import { sinceQuarterEnd } from '../_lib/sinceQuarterEnd.js';

// GET /api/holdings/:cik/:acc?light=1&full=1&cusips=A,B,C
//   light=1   the previous quarter's side of a comparison: tickers from the
//             committed table only, share counts in the following period's
//             shares (splits between the two reports applied)
//   full=1    Pro clients ask for the whole portfolio; the response is then
//             private (never CDN-cached) and complete only if the bearer token
//             belongs to a Pro user
//   cusips=   free clients may ask for up to 10 specific CUSIPs (used to
//             compute quarter-over-quarter changes for the visible top 10).
//             Only CUSIPs among this filing's own ten largest rows, or the
//             ten largest of the same filer's following period, are answered
//             (_lib/freeHoldings.js): the client names rows, it never widens
//             what the free tier may see.
//
// The accession names a period: the response is that period's effective
// snapshot — the original 13F-HR with its 13F-HR/A amendments applied (see
// _lib/amendments.js). An amendment's own accession lands on the same
// snapshot, so old links keep working; `amended` / `amendments` say what was
// applied.
//
// Free tier: the top FREE_ROWS positions plus the true totals (aum, count).
// Everything below that line is Pro data and never leaves the server.
const ACC_RE = /^\d{10}-\d{2}-\d{6}$/;

// What the page says about the whole book, from the whole book: the free view
// carries its ten largest rows, and a sum over those passed for the total
// (Citadel's page said 8% in puts where the filing has 37%). From the
// complete table when it was read, else from the stored snapshot's totals
// and the nightly history's row for the quarter; a figure neither knows is
// left out, never estimated.
//   { optionValue, options?: { put, call }, optionLines?, shareCount?, top10? }
export function bookFigures({ aum, positions, complete, putCallValue = null, quarter = null, topValue = null }) {
  const optionValue = Math.round(putCallValue ?? optionNotional(positions));
  const base = weightBase(aum, optionValue);
  const out = { optionValue };
  const shares = positions.filter((p) => !p.putCall);
  if (complete) {
    const put = optionNotional(positions.filter((p) => /put/i.test(p.putCall || '')));
    out.options = { put: weightOf(put, base), call: weightOf(optionNotional(positions) - put, base) };
    out.optionLines = positions.length - shares.length;
    out.shareCount = shares.length;
  } else if (quarter) {
    if (Number.isFinite(quarter.optionLines)) Object.assign(out, { optionLines: quarter.optionLines, shareCount: quarter.count });
    if (Number.isFinite(quarter.putValue)) out.options = { put: weightOf(quarter.putValue, base), call: weightOf(optionValue - quarter.putValue, base) };
  }
  if (!optionValue) out.options = { put: 0, call: 0 };
  // the ten largest share positions, when the rows at hand hold them all
  if (complete || shares.length >= 10 || !positions.some((p) => p.putCall)) out.top10 = shares.slice(0, 10).reduce((s, p) => s + weightOf(p.value, base), 0);
  else if (topValue > 0) out.top10 = weightOf(topValue, base);
  return out;
}

// The value of a tracked fund's ten largest share positions in a quarter, from
// the nightly history (it keeps the hundred largest of every quarter, options
// left out), or null.
export function topShareValue(history, reportDate) {
  const v = Object.values(history?.positions || {})
    .map((e) => (e.series || []).find((r) => r[0] === reportDate)?.[2] || 0)
    .filter((x) => x > 0)
    .sort((a, b) => b - a);
  return v.length >= 10 ? v.slice(0, 10).reduce((s, x) => s + x, 0) : null;
}

export default async function handler(req, res) {
  const cik = String(req.query.cik || '').replace(/\D/g, '');
  const acc = String(req.query.acc || '');
  const light = req.query.light === '1';
  const wantFull = req.query.full === '1';
  const cusipFilter = parseCusipFilter(req.query.cusips);
  if (!cik || cik.length > 10 || !ACC_RE.test(acc)) {
    return res.status(400).json({ error: 'Invalid cik/acc' });
  }

  try {
    // The free view — the ten largest rows and the true totals — is what the
    // universe build stored for this filing, when it is the filer's latest.
    // That answers without EDGAR; everything else reads the filing.
    // …unless it was stored before the filer restated a misfiled original
    // (config/misfiled-books.json `correctedBy`): that snapshot is another
    // filer's table, and the period is read again with the 13F-HR/A applied.
    const stored = !wantFull && !cusipFilter.length ? latestHoldings(cik, acc) : null;
    const snap = stored && !lacksCorrection(cik, acc, stored.amendments) ? stored : null;
    let holdings = snap;
    let meta = { filingDate: snap?.filingDate || null, reportDate: snap?.reportDate || null };
    let filing = null;
    let filings = [];
    if (!snap || !meta.reportDate) {
      // The filing date decides the ×1000 rule and the amendments decide the
      // snapshot, so both come from EDGAR, never from the client.
      try {
        filings = list13F(await getSubmissions(cik));
        filing = filingForAcc(filings, acc);
      } catch {
        /* non-fatal: the accession is read on its own below */
      }
      if (filing) meta = { filingDate: filing.filingDate, reportDate: filing.reportDate };
    }
    if (!holdings) holdings = filing ? await getEffectiveHoldings(cik, filing) : await getHoldings(cik, acc, null);
    // the restatement could not be applied (EDGAR down, its table unreadable):
    // no answer is better than the other filer's table under this name
    if (lacksCorrection(cik, filing?.acc || acc, holdings.amendments)) {
      return res.status(502).json({ error: 'The restatement of this filing could not be read from EDGAR' });
    }
    const { aum, positions, count: snapCount } = holdings;
    const amended = Boolean(holdings.amended || snap?.amended);
    const amendments = holdings.amendments || snap?.amendments || (filing?.amendments || []).map((a) => ({ acc: a.acc, filingDate: a.filingDate }));
    // T-bill ETFs' weight (cashLike.js): the stored figure on the free view
    // (its ten rows are not the book), the whole book's otherwise; the
    // previous period's only when this is the filer's latest filing
    const cashLike = snap ? (snap.cashLike ?? null) : cashLikeWeight(positions);
    const cashLikePrev = (snap || latestHoldings(cik, filing?.acc || acc))?.cashLikePrev || null;

    const pro = wantFull ? await isPro(req) : false;
    // the stored quarter speaks for this filing only when it was read from it
    const history = snap ? guruHistory(cik) : null;
    const quarter = history?.quarters?.find((q) => q.reportDate === meta.reportDate && q.acc === acc) || null;
    const book = bookFigures({
      aum,
      positions,
      complete: !snap,
      putCallValue: holdings.putCallValue,
      quarter: quarter && quarter.count + (quarter.optionLines || 0) === (snapCount ?? positions.length) ? quarter : null,
      topValue: quarter ? topShareValue(history, meta.reportDate) : null,
    });
    let out = positions;
    let locked = false;
    const total = snapCount ?? positions.length;
    if (!pro) {
      // the following period's free view names the only rows outside this
      // filing's own top ten that a free reader may ask for; unreadable
      // (EDGAR down, no later filing) means none
      let nextTop = null;
      const next = cusipFilter.length ? followingFiling(filings, filing) : null;
      if (next) {
        try {
          const later = latestHoldings(cik, next.acc) || (await getEffectiveHoldings(cik, next));
          if (!lacksCorrection(cik, next.acc, later.amendments)) nextTop = topCusips(later.positions);
        } catch {
          /* fail closed: this filing's own top rows only */
        }
      }
      // a security that changed its CUSIP between the two filings is asked for
      // by the new number and filed here under the old one
      out = freeRows(positions, cusipFilter, nextTop, (c) => tickerFor(c) || c);
      locked = total > out.length;
    }

    let tickers = {};
    if (light) {
      // the previous quarter's side of a comparison: identities from the
      // committed table, and the share counts in the shares of the following
      // period, so a split between the two is not a purchase
      for (const p of out) tickers[p.cusip] = tickerFor(p.cusip);
      const next = followingFiling(filings, filing);
      if (next && meta.reportDate) out = splitAdjustPrev({ positions: out }, meta.reportDate, next.reportDate).positions;
    } else {
      // Resolve tickers for the largest positions only (rate-limit friendly).
      tickers = await mapCusipsToTickers(out.slice(0, 250).map((p) => p.cusip));
    }

    if (wantFull) noStore(res);
    else res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate=604800');
    res.status(200).json({
      cik,
      // the period's base accession, whichever accession was asked for
      acc: filing?.acc || acc,
      ...meta,
      aum,
      // the option lines' notional inside aum; the page shows the shares'
      // value as the portfolio and this apart (13F reports an option at the
      // underlying shares' value: Citadel 2026 Q2, $701B of $875B)
      ...book,
      count: total,
      ...(cashLike != null ? { cashLike } : {}),
      ...(cashLikePrev ? { cashLikePrev } : {}),
      locked,
      amended,
      ...(amended ? { amendments } : {}),
      ...(holdings.unitFix ? { unitFix: true } : {}),
      positions: out.map((p) => {
        const ticker = tickers[p.cusip] ?? null;
        const co = ticker ? companyName(ticker) : null;
        // "Since quarter end" (the field keeps its first name, sinceReport):
        // the archive close at the filing's quarter end against the archive's
        // latest close — one split-adjusted series on both sides. Share rows
        // only; an option row's value is a notional, not a price position.
        let sinceReport = null;
        if (ticker && !p.putCall && meta.reportDate) {
          const qe = closeOn(ticker, meta.reportDate);
          sinceReport = sinceQuarterEnd(qe, qe ? readSeries(ticker)?.prices?.at(-1)?.close : null);
        }
        return { ...p, ticker, sinceReport, ...(co ? { coName: co.name } : {}) };
      }),
    });
  } catch (err) {
    if (err?.code === 'NO_INFO_TABLE') {
      return res.status(404).json({ error: String(err.message), code: 'no-info-table' });
    }
    res.status(502).json({ error: String(err.message || err) });
  }
}
