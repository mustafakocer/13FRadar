import { useEffect, useMemo, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { fmtMoney, fmtNum, fmtPct, fmtTurnover, deltaClass, quarterLabel, fmtDayRange } from '../lib/format.js';
import { useI18n } from '../i18n.jsx';
import { track, EVENTS } from '../lib/analytics.js';
import FavoriteButton from '../components/FavoriteButton.jsx';
import PositionCards from '../components/PositionCards.jsx';
import ChartBox from '../components/ChartBox.jsx';
import { AumLineChart, FlowBarChart, PortfolioPie, SectorPie, BenchmarkBars, BacktestChart } from '../components/Charts/index.js';
import HoldingsTable from '../components/HoldingsTable.jsx';
import GuruForm4 from '../components/GuruForm4.jsx';
import PerformanceCard from '../components/PerformanceCard.jsx';
import { useSeo } from '../seo.jsx';
import Faq, { Disclaimer } from '../components/Faq.jsx';
import AnswerBox from '../components/AnswerBox.jsx';
import { managerSeo } from '../lib/seoTemplates.js';
import { reportLink } from '../lib/reportLink.js';
import { portfolioValue, shareLines } from '../lib/answerBox.js';
import { managerPath } from '../lib/paths.js';
import { securityLabel } from '../lib/label.js';
import CompanyName from '../components/CompanyName.jsx';
import { markFilingSeen } from '../hooks/useSeenFilings.js';
import { useAuth } from '../auth.jsx';
import Paywall from '../components/Paywall.jsx';
import { useStaticReturns } from '../hooks/useStaticReturns.js';
import { SkeletonRows, SkeletonStats } from '../components/Skeleton.jsx';
import { managerStyle } from '../data/popular.js';
import ChangeStory from '../components/ChangeStory.jsx';
import InfoTip from '../components/InfoTip.jsx';
import Ico from '../components/Ico.jsx';
import TickerLogo from '../components/TickerLogo.jsx';
import { useFundFlags, NOTE_KINDS } from '../hooks/useFundFlags.js';
import { Printer, FlaskConical, Target, Link as LinkIcon, Newspaper, TriangleAlert, TrendingUp, ShieldCheck } from 'lucide-react';
import FilingStatus from '../components/FilingStatus.jsx';
import FundNotes from '../components/FundNotes.jsx';
import LeadForm from '../components/LeadForm.jsx';

// The same shape as the consensus page: the four numbers that frame the
// quarter, the segments of the page as pages of their own — /guru/<slug>,
// /guru/<slug>/changes, /mix, /history, /backtest — and on each one thing: a
// table, or a pair of charts, rather than everything at once. The old overview stacked six stat cards, a top-ten table, two charts
// and the backtest in a single scroll and then repeated the table on another
// tab; a reader looking for one number had to pass every other one.
const TABS = ['portfolio', 'changes', 'mix', 'history', 'backtest'];
// the horizons of api/_lib/performance.js the comparison chart draws
const BENCH_HORIZONS = ['y1', 'y3', 'y5', 'y10'];

function Loading({ t }) {
  return (
    <div className="loading">
      <div className="spinner" />
      {t('common.loading')}
    </div>
  );
}

function Kpi({ label, tip, value, sub, cls = '' }) {
  return (
    <div className="card" style={{ padding: '12px 16px' }}>
      <div className="small muted">
        {label}
        {tip && <InfoTip tip={tip} />}
      </div>
      <div className={cls} style={{ fontSize: 20, fontWeight: 800, fontVariantNumeric: 'tabular-nums', marginTop: 2 }}>
        {value}
      </div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}

// segment: which sub-page this route mounts; the routes pass it in because
// the sub-page path is a fixed word, not a URL parameter.
export default function Manager({ segment = 'portfolio' }) {
  const { cik: cikParam, slug } = useParams();
  const { t, lang } = useI18n();
  // "2026-08-14" → "14 Ağu 2026": filing dates as a reader writes them
  const fmtDay = (iso) =>
    iso
      ? new Date(`${iso}T00:00:00Z`).toLocaleDateString(lang === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      : '—';
  // /guru/:slug and /filer/:slug resolve to a CIK first (seeded on the server)
  const slugQ = useQuery({
    queryKey: ['slug', slug],
    queryFn: () => api.slug(slug),
    enabled: !!slug,
    staleTime: Infinity,
    retry: 0,
  });
  const cik = cikParam || slugQ.data?.cik || null;
  const flagOf = useFundFlags();
  const { isPro, user } = useAuth();

  const tab = TABS.includes(segment) ? segment : 'portfolio';
  const [selAcc, setSelAcc] = useState(null);
  const [btOn, setBtOn] = useState(false);
  // the backtest button is inert in the server HTML: a click before hydration
  // went nowhere, so it stays disabled until the effect runs on the client
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  const mgr = useQuery({ queryKey: ['manager', cik], queryFn: () => api.manager(cik), enabled: !!cik });

  const filings = mgr.data?.filings || [];
  // the newest valid filing: a newest one carrying another filer's table is
  // skipped (api/_lib/misfiledBooks.js pageFiling), the page says so
  const acc = selAcc || mgr.data?.defaultAcc || filings[0]?.acc;
  const fallback = mgr.data?.fallback || null;
  const filing = filings.find((f) => f.acc === acc);
  const prevFiling = filings[filings.findIndex((f) => f.acc === acc) + 1];

  // Pro asks for the whole portfolio (private response); free gets the
  // server-truncated top 10 plus the true totals.
  const holdings = useQuery({
    queryKey: ['holdings', cik, acc, isPro],
    queryFn: () => api.holdings(cik, acc, isPro ? { full: '1' } : {}),
    enabled: !!acc,
    staleTime: 6 * 60 * 60 * 1000,
    // a pre-2013 text filing will not grow an XML table on a second try
    retry: (n, e) => e?.code !== 'no-info-table' && n < 1,
  });

  // Previous quarter for change detection. Free users may only fetch the
  // CUSIPs they can already see, so exits below the top 10 stay Pro-only.
  const visibleCusips = (holdings.data?.positions || []).slice(0, 10).map((p) => p.cusip);
  const prevHoldings = useQuery({
    queryKey: ['holdings-light', cik, prevFiling?.acc, isPro, isPro ? '' : visibleCusips.join(',')],
    queryFn: () =>
      api.holdings(
        cik,
        prevFiling.acc,
        isPro ? { light: '1', full: '1' } : { light: '1', cusips: visibleCusips.join(',') }
      ),
    enabled: !!prevFiling && (isPro || visibleCusips.length > 0),
    staleTime: 6 * 60 * 60 * 1000,
  });

  // What this filing bought and sold vs the one before: one answer for the
  // FAQ and the Changes tab (GET /api/changes; by shares, complete books).
  // Free: true counts and the five largest lines per list; Pro: every line.
  const changes = useQuery({
    queryKey: ['changes', cik, acc, isPro],
    queryFn: () => api.changes(cik, acc, isPro ? { full: '1' } : {}),
    enabled: !!acc,
    staleTime: 6 * 60 * 60 * 1000,
  });
  const changesData = changes.data?.available ? changes.data : null;

  const aumHist = useQuery({
    queryKey: ['aum', cik],
    queryFn: () => api.aumHistory(cik),
    enabled: !!cik,
    staleTime: 6 * 60 * 60 * 1000,
  });

  const topTickers = useMemo(
    () =>
      (holdings.data?.positions || [])
        .filter((p) => !p.putCall)
        .slice(0, 50)
        .map((p) => p.ticker)
        .filter(Boolean),
    [holdings.data]
  );

  // returns come from the precomputed static file — zero per-symbol calls
  const returns = useStaticReturns();

  const sectorTickers = topTickers.slice(0, 25);
  const sectors = useQuery({
    queryKey: ['sectors', sectorTickers.join(',')],
    queryFn: () => api.sectors(sectorTickers),
    enabled: tab === 'mix' && sectorTickers.length > 0,
    staleTime: 24 * 60 * 60 * 1000,
  });

  // precomputed 10-year history for curated gurus (404 for other filers)
  const hist = useQuery({
    queryKey: ['guru-history', cik, isPro],
    queryFn: () => api.guruHistory(cik, { full: isPro }),
    enabled: !!cik,
    staleTime: 6 * 60 * 60 * 1000,
    retry: 0,
  });
  const hasHist = !!hist.data?.quarters?.length;
  const guruSlug = mgr.data?.kind === 'guru' ? mgr.data.slug : null;

  // the fund's own Form 4 lines (10%+ owner trades inside the quarter);
  // empty for most filers, so the card only appears when there are rows
  // chained 13F portfolio returns vs SPY (nightly; 404 outside the curated set)
  const perf = useQuery({
    queryKey: ['guru-performance', cik],
    queryFn: () => api.guruPerformance(cik),
    enabled: !!cik,
    staleTime: 6 * 60 * 60 * 1000,
    retry: 0,
  });

  const form4 = useQuery({
    queryKey: ['guru-form4', cik],
    queryFn: () => api.guruForm4(cik),
    enabled: !!cik,
    staleTime: 30 * 60 * 1000,
    retry: 0,
  });

  const seo = useMemo(
    () =>
      managerSeo({
        lang,
        cik,
        manager: mgr.data,
        filing,
        holdings: holdings.data,
        changes: changesData,
        history: hist.data || null,
        segment: tab,
      }),
    [lang, cik, mgr.data, filing, holdings.data, changesData, hist.data, tab]
  );
  useSeo(seo);

  // mark the latest filing as "seen" for watchlist NEW badges
  const latestFiled = filings[0]?.filingDate;
  // A 13F is due 45 days after the quarter it covers, so a fund that is still
  // filing is never more than ~135 days behind. Past that, EDGAR has nothing
  // newer under this CIK — the fund stopped filing, or it files under another
  // entity now — and the positions below are history, not a current portfolio.
  // The fallback for a page built from stored data; from EDGAR's own feed the
  // API says which it is (FilingStatus).
  const newestReport = filings[0]?.reportDate;
  const dormant =
    !mgr.data?.status && newestReport && (Date.now() - Date.parse(`${newestReport}T00:00:00Z`)) / 86400000 > 200;
  useEffect(() => {
    if (mgr.data && latestFiled) markFilingSeen(mgr.data.cik, latestFiled);
  }, [mgr.data, latestFiled]);

  const backtest = useQuery({
    queryKey: ['backtest', cik],
    queryFn: () => api.backtest(cik, { quarters: 8, top: 15 }),
    enabled: btOn,
    staleTime: 6 * 60 * 60 * 1000,
    retry: 1,
  });

  // related managers by holdings overlap (nightly precompute; 404 = none)
  const related = useQuery({
    queryKey: ['related', cik],
    queryFn: () => api.related(cik),
    enabled: !!cik,
    staleTime: 24 * 60 * 60 * 1000,
    retry: 0,
  });

  const mstats = useQuery({
    queryKey: ['mstats', cik],
    queryFn: () => api.managerStats(cik),
    enabled: !!cik,
    staleTime: 6 * 60 * 60 * 1000,
    retry: 1,
  });

  if (slug && slugQ.error) return <div className="error-box">{t('common.error')}: {t('manager.unknownSlug')}</div>;
  if (!cik || mgr.isLoading) return <Loading t={t} />;
  if (mgr.error) return <div className="error-box">{t('common.error')}: {String(mgr.error.message)}</div>;

  const positions = holdings.data?.positions || [];
  const history = aumHist.data?.history || [];
  // every figure on the page is the shown filing's: an older quarter used to
  // carry the newest one's change, turnover and new/exited counts
  const latest = history.find((h) => h.reportDate === filing?.reportDate) || null;
  const isLatest = !!filing && filing.acc === (mgr.data?.defaultAcc || filings[0]?.acc);
  const top10 = holdings.data?.top10 ?? null;

  // The fund's return has ONE source: the chained 13F return of the nightly
  // job (api/_lib/performance.js), the same figure the home card prints.
  // The page used to carry a second one — today's weights × each stock's
  // 365-day return over the rows the viewer's plan was sent — which gave a
  // different number for the same fund (and another one per plan). It is
  // gone: where the chained figure is missing nothing is shown in its place.
  const horizons = perf.data?.horizons || null;
  const y1 = isLatest && horizons?.y1?.port != null ? horizons.y1 : null;
  const y1Range = y1 ? fmtDayRange(y1.from, y1.to || perf.data?.asOf, lang) : null;
  // portfolio vs SPY, each bar pair over that horizon's own window — the
  // one the chain measured both sides on
  const benchPeriods = BENCH_HORIZONS.filter((k) => horizons?.[k]?.port != null && horizons[k].spy != null).map((k) => ({
    period: t(`perf.${k}`),
    [t('manager.portfolioSeries')]: horizons[k].port,
    SPY: horizons[k].spy,
  }));
  const benchSeries = benchPeriods.length ? [t('manager.portfolioSeries'), 'SPY'] : null;
  // only a curated guru has a chained return; another filer's strip has
  // three cells rather than a cell that can never fill
  const showYear = isLatest && (mgr.data.kind === 'guru' || !!y1);

  const quarterRow = hist.data?.quarters?.find((q) => q.reportDate === filing?.reportDate) || null;
  const statsNow = isLatest && mstats.data?.quarters >= 2 ? mstats.data : null;
  const ms = statsNow || (quarterRow?.newCount != null ? { newCount: quarterRow.newCount, exitCount: quarterRow.exitCount, turnoverLatest: quarterRow.turnover } : null);
  const ready = !holdings.isLoading && !holdings.error;
  const optionRows = positions.filter((p) => p.putCall);
  // the fund's canonical front, which every segment hangs off
  const base = mgr.data.path || managerPath(mgr.data.cik);
  const secUrl = filing
    ? `https://www.sec.gov/Archives/edgar/data/${Number(mgr.data.cik)}/${String(filing.acc).replace(/-/g, '')}/`
    : null;
  // A quarter is one row whatever was filed for it; when a 13F-HR/A was
  // folded into the snapshot the page says so, with the date, in one badge.
  const amendments = holdings.data?.amendments || filing?.amendments || [];
  const amendedOn = (holdings.data?.amended || filing?.amended) && amendments.length ? amendments.map((a) => a.filingDate).join(', ') : null;

  // the H1 is the entity's full name (SEO and the tests read it as such)
  const shown = mgr.data.displayName || mgr.data.name;
  // the archived report while it is the current quarter's, else the live quarter page
  const report = reportLink({ latest: mgr.data.latestReport, quarterEnd: mgr.data.consensusQuarter });

  return (
    <div className="fund">
      <div className="fund-head">
        <div className="fund-id">
          <div className="fund-title">
            <h1>{shown}</h1>
          </div>
          <div className="fund-actions no-print">
            <FavoriteButton cik={mgr.data.cik} name={mgr.data.name} />
            <button className="btn ghost sm" onClick={() => { track(EVENTS.export, { kind: 'pdf', what: 'manager' }); window.print(); }}>
              <Ico icon={Printer} /> {t('manager.print')}
            </button>
            <select className="select" value={acc || ''} onChange={(e) => setSelAcc(e.target.value)} aria-label={t('manager.filings')}>
              {filings.map((f) => (
                <option key={f.acc} value={f.acc}>
                  {quarterLabel(f.reportDate)}{f.amended ? ' ✎' : ''}{fallback?.misfiled.acc === f.acc ? ` (${t('manager.invalid')})` : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="page-head" style={{ marginBottom: 0 }}>
          <div>
            <div className="sub">
              {[
                mgr.data.displayName && mgr.data.displayName !== mgr.data.name ? mgr.data.name : null,
                mgr.data.city ? `${mgr.data.city}, ${mgr.data.state}` : null,
                filing ? `${t('manager.quarterEnd')}: ${fmtDay(filing.reportDate)}` : null,
                filing ? `${t('manager.filedOn')}: ${fmtDay(filing.filingDate)}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
              {/* Straight to the document these numbers were read from, so a
                  reader can check a figure against the filing itself rather
                  than take the site's word for it. The registry number lives
                  in this link's tooltip, not in the page text. */}
              {secUrl && (
                <>
                  {' · '}
                  <a href={secUrl} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }} title={`SEC EDGAR · CIK ${mgr.data.cik}`}>{t('guru.verify')} ↗</a>
                </>
              )}
              {mgr.data.proof?.acc === acc && (
                <>
                  {' · '}
                  <Link to="/accuracy" data-proof={mgr.data.proof.kind} style={{ textDecoration: 'underline' }} title={t('manager.proof.tip')}>
                    <Ico icon={ShieldCheck} size={14} />{' '}
                    {t(`manager.proof.${mgr.data.proof.kind}`).replace('{n}', fmtNum(mgr.data.proof.lines ?? 0))}
                  </Link>
                </>
              )}
              {managerStyle(mgr.data.cik) && (
                <span className="badge plain sm" style={{ marginLeft: 8 }}>{t(`style.${managerStyle(mgr.data.cik)}`)}</span>
              )}
              {amendedOn && (
                <span className="badge plain sm" style={{ marginLeft: 8 }} title={t('tips.amended')}>
                  {t('manager.amended').replace('{d}', amendedOn)}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* ---- the strip: last year, size, lines, concentration ---------- */}
        {ready && (
          <div className={`fund-stats${showYear ? '' : ' three'}`}>
            {showYear && (
              <div className="fund-stat" data-y1={y1 ? y1.port : ''}>
                <span className="k"><Ico icon={TrendingUp} size={16} /> {t('fund.lastYear')}</span>
                <b className={y1 ? deltaClass(y1.port) : ''}>{y1 ? fmtPct(y1.port) : '—'}</b>
                <span className="s wrap">
                  {y1
                    ? [y1.spy != null ? `SPY ${fmtPct(y1.spy)}` : null, y1Range].filter(Boolean).join(' · ')
                    : perf.isLoading ? '' : t('common.na')}
                </span>
              </div>
            )}
            <div className="fund-stat">
              <span className="k">{t('manager.aum')}<InfoTip tip="tips.aum" /></span>
              {/* the shares' value; an option line's 13F value is the
                  underlying's notional, shown apart (tips.notional) */}
              <b>{fmtMoney(portfolioValue(holdings.data))}</b>
              <span className="s">{latest?.qoq != null ? <>{t('manager.qoq')} <b className={deltaClass(latest.qoq)}>{fmtPct(latest.qoq)}</b></> : filing && quarterLabel(filing.reportDate)}</span>
              {holdings.data?.optionValue > 0 && (
                <span className="s" data-options={holdings.data.optionValue} title={t('tips.notional')}>
                  {t('manager.optionsNotional').replace('{v}', fmtMoney(holdings.data.optionValue))}
                </span>
              )}
              {/* T-bill ETFs' weight (api/_lib/cashLike.js): the cash a 13F
                  can show; beside the previous period's when the build kept it */}
              {(holdings.data?.cashLike > 0 || holdings.data?.cashLikePrev?.w > 0) && (
                <span className="s" data-cashlike={holdings.data.cashLike ?? ''}>
                  {t('manager.cashLike').replace('{w}', fmtPct(holdings.data.cashLike ?? 0, { sign: false }))}
                  {holdings.data.cashLikePrev && (
                    <> · {t('manager.cashLikePrev').replace('{q}', quarterLabel(holdings.data.cashLikePrev.reportDate)).replace('{w}', fmtPct(holdings.data.cashLikePrev.w, { sign: false }))}</>
                  )}
                  <InfoTip tip="tips.cashLike" />
                </span>
              )}
            </div>
            <div className="fund-stat">
              <span className="k">{t('manager.positions')}</span>
              <b>{fmtNum(shareLines(holdings.data))}</b>
              <span className="s">{ms ? t('manager.kpi.newExit').replace('{n}', fmtNum(ms.newCount ?? 0)).replace('{m}', fmtNum(ms.exitCount ?? 0)) : latest?.yoy != null ? <>{t('manager.yoy')} <b className={deltaClass(latest.yoy)}>{fmtPct(latest.yoy)}</b></> : null}</span>
            </div>
            <div className="fund-stat">
              <span className="k">{t('manager.top10')}<InfoTip tip="tips.top10" /></span>
              <b>{top10 != null ? fmtPct(top10, { sign: false }) : '—'}</b>
              <span className="s">{ms ? (ms.turnoverLatest != null && ms.turnoverLatest < 5 ? t('manager.kpi.lowTurnover') : `${t('manager.kpi.turnover')} ${fmtTurnover(ms.turnoverLatest)}`) : latest?.estFlow != null ? <>{t('manager.estFlow')} <b className={deltaClass(latest.estFlow)}>{fmtMoney(latest.estFlow)}</b></> : null}</span>
            </div>
          </div>
        )}

        {/* ---- segments ------------------------------------------------ */}
        {ready && (
          <nav className="home-tabs fund-tabs" aria-label={t('stock.sections')}>
            {TABS.map((k) => (
              <Link
                key={k}
                to={k === 'portfolio' ? base : `${base}/${k}`}
                className={`home-tab${tab === k ? ' on' : ''}${k === 'backtest' ? ' no-print' : ''}`}
                aria-current={tab === k ? 'page' : undefined}
              >
                {t(`manager.tab.${k}`)}
                {k === 'backtest' && !isPro && <span className="badge pro sm" style={{ marginLeft: 6 }}>PRO</span>}
              </Link>
            ))}
          </nav>
        )}
      </div>

      <FilingStatus status={mgr.data.status} cik={mgr.data.cik} />
      <FundNotes leadership={mgr.data.leadership} lineage={mgr.data.lineage} />

      {dormant && (
        <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }}>
          <span className="small">
            <Ico icon={TriangleAlert} size={14} />{' '}
            {t('manager.dormant').replace('{q}', quarterLabel(filings[0].reportDate)).replace('{d}', filings[0].filingDate)}
          </span>
        </div>
      )}

      {fallback && acc !== fallback.misfiled.acc && (
        <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }} data-fallback={fallback.misfiled.acc}>
          <span className="small">
            <Ico icon={TriangleAlert} size={14} />{' '}
            {t('manager.fallback')
              .replace('{q}', quarterLabel(fallback.reportDate))
              .replaceAll('{mq}', quarterLabel(fallback.misfiled.reportDate))
              .replace('{other}', fallback.misfiled.copyOfName || fallback.misfiled.copyOf)}
          </span>
        </div>
      )}

      {mgr.data?.misfiled && (!mgr.data.misfiled.acc || mgr.data.misfiled.acc === acc) && (
        <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }}>
          <span className="small">
            <Ico icon={TriangleAlert} size={14} />{' '}
            {t('manager.misfiled')
              .replace('{other}', mgr.data.misfiled.copyOfName || mgr.data.misfiled.copyOf)
              .replace('{declared}', mgr.data.misfiled.declared != null ? fmtMoney(mgr.data.misfiled.declared) : '—')}
          </span>
        </div>
      )}

      {(mgr.data?.notes || [])
        .filter((n) => NOTE_KINDS.includes(n.kind) && (!n.acc || n.acc === acc))
        .map((n) => (
          <div key={`${n.kind}-${n.acc}`} className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }}>
            <span className="small">
              <Ico icon={TriangleAlert} size={14} />{' '}
              {n.kind === 'incomplete-table' || n.kind === 'previous-table'
                ? t(n.kind === 'incomplete-table' ? 'manager.incompleteTable' : 'manager.previousTable')
                    .replace('{declaredLines}', fmtNum(Number(n.declaredLines)))
                    .replace('{tableLines}', fmtNum(Number(n.tableLines)))
                    .replace('{declared}', fmtMoney(n.declared))
                    .replace('{table}', fmtMoney(n.table))
                : t('manager.coverTotal').replace('{declared}', fmtMoney(n.declared)).replace('{table}', fmtMoney(n.table))}
            </span>
          </div>
        ))}

      {/* tonight's check found the totals apart and nobody has looked yet, or
          the latest filing is for an old period (client/public/fund-flags.json):
          said plainly, until a note replaces the first */}
      {(() => {
        const f = flagOf(cik);
        const noted = (mgr.data?.notes || []).some((n) => NOTE_KINDS.includes(n.kind) && (!n.acc || n.acc === acc));
        if (f?.kind === 'stale' && f.acc === acc && (mgr.data?.status || dormant)) return null; // said above
        if (f?.kind === 'stale' && f.acc === acc) {
          return (
            <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }} data-flag="stale">
              <span className="small">
                <Ico icon={TriangleAlert} size={14} />{' '}
                {t('manager.staleFiling').replace('{q}', quarterLabel(f.reportDate))}
              </span>
            </div>
          );
        }
        if (!f || f.kind !== 'review' || f.acc !== acc || noted) return null;
        return (
          <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }} data-flag="review">
            <span className="small">
              <Ico icon={TriangleAlert} size={14} />{' '}
              {t('manager.underReview').replace('{declared}', fmtMoney(f.declared)).replace('{table}', fmtMoney(f.table))}
            </span>
          </div>
        );
      })()}

      <AnswerBox text={seo.answer} />

      {holdings.isLoading && (
        <>
          <SkeletonStats />
          <div className="mt16"><SkeletonRows rows={7} /></div>
        </>
      )}
      {holdings.error &&
        (holdings.error.code === 'no-info-table' ? (
          <div className="muted" data-no-info-table>{t('manager.noInfoTable')}</div>
        ) : (
          <div className="error-box">{t('common.error')}: {String(holdings.error.message)}</div>
        ))}

      {ready && (
        <>
          {/* ---- one thing per segment ----------------------------------- */}
          {tab === 'portfolio' && form4.data?.count > 0 && <GuruForm4 data={form4.data} />}
          {tab === 'portfolio' && (
            <HoldingsTable
              positions={positions}
              prevPositions={prevHoldings.data?.positions || null}
              returns={returns.data}
              cik={mgr.data.cik}
              total={holdings.data?.count}
              locked={!!holdings.data?.locked}
              exportName={`13F_${mgr.data.cik}_${filing?.reportDate || ''}.xlsx`}
              timeHeld={hasHist ? hist.data.timeHeld : null}
              cost={hasHist && hist.data.cost ? hist.data.cost : null}
              historyLocked={Boolean(hasHist && hist.data.locked)}
              form4={form4.data?.count > 0 ? form4.data.byTicker : null}
              guruSlug={guruSlug}
              reportDate={filing?.reportDate || null}
            />
          )}

          {tab === 'changes' && (
            <>
              <ChangeStory changes={changesData} />
              <PositionCards positions={positions} changes={changesData} />
            </>
          )}

          {tab === 'mix' && (
            <>
              <div className="grid grid-2">
                <div className="card">
                  <h3>{t('manager.composition')}</h3>
                  <ChartBox height={300}><PortfolioPie positions={positions} /></ChartBox>
                </div>
                <div className="card">
                  <h3>{t('manager.sectors')}</h3>
                  {/* The box stays mounted while the sector lookup runs: the
                      chart takes a `loading` flag instead of being swapped
                      for a spinner and re-created when the answer lands. */}
                  <ChartBox height={300}>
                    <SectorPie positions={positions.filter((p) => !p.putCall).slice(0, 25)} sectors={sectors.data} loading={sectors.isLoading} />
                  </ChartBox>
                  <p className="muted small mt8">{t('manager.sectorsNote').replace('{n}', fmtNum(Math.min(25, positions.filter((p) => !p.putCall).length)))}</p>
                </div>
              </div>
              {benchSeries && (
                <div className="card mt16">
                  <h3>{t('manager.benchmark')}</h3>
                  <ChartBox height={240}><BenchmarkBars periods={benchPeriods} series={benchSeries} /></ChartBox>
                  <p className="muted small mt8">
                    {t('manager.benchmarkNote')}
                    {y1Range ? ` ${t('perf.y1')}: ${y1Range}.` : ''}
                  </p>
                </div>
              )}
              {(optionRows.length > 0 || holdings.data?.optionValue > 0) && (
                <div className="card mt16">
                  <h3><Ico icon={Target} /> {t('manager.options')}</h3>
                  <div className="head-badges" style={{ marginBottom: 12 }}>
                    <span className="badge plain">
                      PUT {holdings.data?.options ? fmtPct(holdings.data.options.put, { sign: false }) : '—'}
                    </span>
                    <span className="badge plain">
                      CALL {holdings.data?.options ? fmtPct(holdings.data.options.call, { sign: false }) : '—'}
                    </span>
                  </div>
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th className="l">{t('table.symbol')}</th>
                          <th className="l">{t('table.company')}</th>
                          <th>{t('table.type')}</th>
                          <th>{t('opt.notional')} <InfoTip tip="tips.notional" /></th>
                          <th>{t('table.weight')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {optionRows.map((p) => (
                          <tr key={`${p.cusip}|${p.putCall}`}>
                            <td className="l">
                              {p.ticker ? (
                                <Link to={`/stock/${p.ticker}?cusip=${p.cusip}`} className="tk-cell" style={{ fontWeight: 700 }}><TickerLogo ticker={p.ticker} size={18} /> {p.ticker}</Link>
                              ) : (
                                <span className="muted small" title={p.cusip}>{securityLabel(p).text}</span>
                              )}
                            </td>
                            <td className="l"><CompanyName name={p.coName || p.issuer} /></td>
                            <td><span className="badge type">{/put/i.test(p.putCall) ? 'Put' : 'Call'}</span></td>
                            <td className="num">{fmtMoney(p.value)}</td>
                            <td className="num">{fmtPct(p.weight, { sign: false, digits: 2 })}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="muted small mt8">{t('manager.optionsNote')}</p>
                </div>
              )}
            </>
          )}

          {tab === 'history' && (
            <>
              {perf.data && <div style={{ marginBottom: 16 }}><PerformanceCard data={perf.data} /></div>}
              <div className="card">
                <h3>{t('manager.aumHistory')}</h3>
                <ChartBox height={260}>
                  {aumHist.isLoading ? (
                    <div className="skel" style={{ height: 260, borderRadius: 10 }} />
                  ) : history.length > 1 ? (
                    <AumLineChart history={history} />
                  ) : (
                    <div className="muted small">{t('common.na')}</div>
                  )}
                </ChartBox>
              </div>
              {history.some((h) => h.estFlow != null) && (
                <div className="card mt16">
                  <h3>{t('manager.flowHistory')}</h3>
                  <ChartBox height={200}><FlowBarChart history={history} label={t('manager.estFlow')} /></ChartBox>
                  <p className="muted small mt8">{t('manager.flowNote')}</p>
                </div>
              )}
              {hasHist && (
                <div className="card mt16">
                  <h3>{t('hist.title')} · {hist.data.lookback} {t('screen.quarter')}</h3>
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th className="l">{t('hist.quarter')}</th>
                          <th className="l">{t('hist.filed')}</th>
                          <th>{t('hist.count')}</th>
                          <th>{t('hist.value')}</th>
                          <th>{t('hist.turnover')}<InfoTip tip="tips.turnover" /></th>
                          <th className="l">{t('hist.top10')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...hist.data.quarters].reverse().map((q) => (
                          <tr key={q.acc}>
                            <td className="l">
                              <b>{quarterLabel(q.reportDate)}</b>
                              {q.amended?.length > 0 && (
                                <span className="badge plain sm" style={{ marginLeft: 6 }} title={`13F-HR/A ${q.amended.map((a) => a.filed).join(', ')}`}>
                                  ✎ {t('hist.amended')}
                                </span>
                              )}
                            </td>
                            <td className="l muted">{q.filed}</td>
                            <td className="num">{fmtNum(q.count)}</td>
                            <td className="num">{fmtMoney(portfolioValue({ aum: q.aum, optionValue: q.putCallValue }))}</td>
                            <td className="num">{fmtTurnover(q.turnover)}</td>
                            <td className="l small">
                              {q.top10.map((tk, i) => (
                                <span key={`${tk}-${i}`}>
                                  {i > 0 && ', '}
                                  {/^[A-Z0-9.\-]{1,6}$/.test(tk) ? (
                                    guruSlug ? <Link to={`/guru/${guruSlug}/${tk}`} className="tk-cell"><TickerLogo ticker={tk} size={14} /> {tk}</Link> : <Link to={`/stock/${tk}`} className="tk-cell"><TickerLogo ticker={tk} size={14} /> {tk}</Link>
                                  ) : (
                                    <span className="muted">{tk}</span>
                                  )}
                                </span>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="muted small mt8">{t('hist.splitNote')}</p>
                </div>
              )}
            </>
          )}

          {tab === 'backtest' && (
            <div className="card no-print">
              <h3><Ico icon={FlaskConical} /> {t('manager.backtest')}</h3>
              {!isPro && <Paywall compact />}
              {isPro && !backtest.data && (
                <>
                  <p className="muted small" style={{ marginBottom: 12 }}>{t('manager.backtestNote')}</p>
                  <button className="btn" onClick={() => setBtOn(true)} disabled={!hydrated || (btOn && backtest.isFetching)} data-backtest-run>
                    {btOn && backtest.isFetching ? (
                      <><span className="spinner inline" aria-hidden="true" /> {t('common.loading')}</>
                    ) : (
                      t('manager.backtestRun')
                    )}
                  </button>
                </>
              )}
              {btOn && backtest.error && (
                <div className="muted small">{t('common.error')}: {String(backtest.error.message)}</div>
              )}
              {btOn && backtest.data?.points?.length > 1 && (
                <>
                  <div className="head-badges" style={{ marginBottom: 12 }}>
                    <span className={`badge ${backtest.data.totalPort >= 0 ? 'pos' : 'neg'}`}>
                      {t('manager.portfolioSeries')} {fmtPct(backtest.data.totalPort)}
                    </span>
                    {backtest.data.benchmark && backtest.data.totalSpy != null && (
                      <span className={`badge ${backtest.data.totalSpy >= 0 ? 'pos' : 'neg'}`}>{backtest.data.benchmark} {fmtPct(backtest.data.totalSpy)}</span>
                    )}
                    {backtest.data.coverage != null && (
                      <span
                        className={`badge ${backtest.data.coverage < 70 ? 'warn' : 'plain'}`}
                        title={
                          backtest.data.skipped?.length
                            ? `${t('manager.backtestSkipped')}: ${backtest.data.skipped.map((s) => `${s.ticker || s.issuer || s.cusip} (${t(`manager.backtestReason.${s.reason}`)})`).join(', ')}`
                            : undefined
                        }
                      >
                        {t('manager.backtestCoverage')}: {fmtPct(backtest.data.coverage, { sign: false, digits: 0 })}
                      </span>
                    )}
                  </div>
                  {backtest.data.coverage != null && backtest.data.coverage < 70 && (
                    <div className="notice warn small" style={{ marginBottom: 12 }}>
                      {t('manager.backtestLowCoverage').replace('{pct}', fmtPct(backtest.data.coverage, { sign: false, digits: 0 }))}
                      {backtest.data.skipped?.length > 0 && (
                        <>
                          {' '}
                          {t('manager.backtestSkipped')}: {backtest.data.skipped.map((s) => s.ticker || s.issuer || s.cusip).join(', ')}
                        </>
                      )}
                    </div>
                  )}
                  {!backtest.data.benchmark && <div className="muted small" style={{ marginBottom: 8 }}>{t('manager.backtestNoBenchmark')}</div>}
                  <ChartBox height={260}>
                    <BacktestChart points={backtest.data.points} labels={{ port: t('manager.portfolioSeries') }} benchmark={backtest.data.benchmark} />
                  </ChartBox>
                  <p className="muted small mt8">{t('manager.backtestNote')}</p>
                </>
              )}
              {btOn && backtest.data && !(backtest.data.points?.length > 1) && !backtest.isLoading && (
                <div className="muted small">{t('common.na')}</div>
              )}
            </div>
          )}
        </>
      )}

      {related.data?.related?.length > 0 && (
        <div className="card mt16">
          <h3><Ico icon={LinkIcon} /> {t('related.title')}</h3>
          <p className="muted small" style={{ marginBottom: 8 }}>{t('related.note')}</p>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th className="l">{t('screen.manager')}</th><th>{t('related.overlap')}</th><th className="l">{t('related.shared')}</th></tr></thead>
              <tbody>
                {related.data.related.map((r) => (
                  <tr key={r.cik}>
                    <td className="l"><Link to={r.slug ? `/guru/${r.slug}` : managerPath(r.cik)} style={{ fontWeight: 700 }}>{r.name}</Link></td>
                    <td className="num">{fmtPct(r.jaccard * 100, { sign: false })}</td>
                    <td className="l small">
                      {r.shared.map((tk, i) => (
                        <span key={tk}>{i > 0 && ', '}{/^[A-Z0-9.\-]{1,6}$/.test(tk) ? <Link to={`/stock/${tk}`}>{tk}</Link> : <span className="muted">{tk}</span>}</span>
                      ))}
                      {r.sharedCount > r.shared.length && ` +${r.sharedCount - r.shared.length}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {report && (
        <p className="muted small mt16">
          <Ico icon={Newspaper} /> <Link to={report.to}>{report.id ? t('related.report').replace('{q}', report.id.toUpperCase()) : t('related.reportLive')}</Link> · <Link to="/calendar">{t('cal.title')}</Link>
        </p>
      )}
      {!user && cik && (
        <LeadForm magnet={`guru:${cik}`} compact className="mt16" title={t('lead.guru.title')} text={t('lead.guru.text')} cta={t('lead.guru.cta')} />
      )}
      <Faq items={seo.faq} />
      <Disclaimer />
    </div>
  );
}
