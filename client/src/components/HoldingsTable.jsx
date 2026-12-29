import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { fmtMoney, fmtNum, fmtPct, fmtPx, deltaClass, quarterLabel, fmtDay } from '../lib/format.js';
import { exportHoldingsToExcel } from '../lib/exportExcel.js';
import { useI18n } from '../i18n.jsx';
import { track, EVENTS } from '../lib/analytics.js';
import { securityLabel, displayCompany } from '../lib/label.js';
import CompanyName from './CompanyName.jsx';
import TickerLogo from './TickerLogo.jsx';
import { useAuth } from '../auth.jsx';
import { Suspense } from 'react';
import { SparkBar } from './Charts/index.js';
import Paywall from './Paywall.jsx';
import ProGate from './ProGate.jsx';
import Ico from './Ico.jsx';
import { Download } from 'lucide-react';
import { keyOf } from '../lib/portfolioChanges.js';
import { timeHeldLabel } from '../lib/timeHeld.js';
import { heldBeforeListing } from '../lib/newListings.js';
import { useListedOn } from '../hooks/useListedOn.js';
import { shortDay } from './GuruForm4.jsx';

const COLS = [
  { key: 'rank', tKey: 'table.rank', left: true },
  { key: 'ticker', tKey: 'table.symbol', left: true },
  { key: 'issuer', tKey: 'table.company', left: true },
  { key: 'value', tKey: 'table.value' },
  { key: 'weight', tKey: 'table.weight', tip: 'tips.weight' },
  { key: 'delta', tKey: 'table.delta', tip: 'tips.delta' },
  { key: 'shares', tKey: 'table.shares' },
  { key: 'ret1y', tKey: 'table.ret1y' },
  { key: 'retYtd', tKey: 'table.retYtd' },
  { key: 'sinceReport', tKey: 'table.sinceReport', tip: 'tips.sinceReport' },
];

// Expanded row: weight history across recent quarters for one CUSIP.
function HistoryPanel({ cik, cusip, type, t }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['poshist', cik, cusip, type],
    queryFn: () => api.positionHistory(cik, cusip, type),
    staleTime: 6 * 60 * 60 * 1000,
    retry: false,
  });
  if (error?.status === 402) return <Paywall compact />;
  if (isLoading) return <div className="muted small">{t('common.loading')}</div>;
  const hist = data?.history || [];
  const held = hist.filter((h) => h.weight > 0);
  if (!held.length) return <div className="muted small">{t('common.na')}</div>;
  return (
    <div className="row" style={{ gap: 24, alignItems: 'center' }}>
      <div>
        <b>{held.length}</b> {t('poshist.quarters')}
        <div className="muted small">
          {held.map((h) => `${quarterLabel(h.reportDate)}: ${fmtPct(h.weight, { sign: false })}`).join(' · ')}
        </div>
      </div>
      <div style={{ width: 220 }}>
        <Suspense fallback={<div style={{ height: 44 }} />}>
          <SparkBar values={hist.map((h) => h.weight)} />
        </Suspense>
      </div>
    </div>
  );
}

// timeHeld: { [cusip]: { quarters } } from the guru history, when the filer
// has one — it adds a column, and the top-ten table this replaced used to be
// the only place it showed. guruSlug turns the label into a link to the
// guru × ticker page.
// cost: { [cusip]: { avgBuy, gainPct } } from the same history — the
// estimated average purchase price (api/_lib/costBasis.js) and today's
// price against it; two more columns, and "biggest wins / losses" is a
// click on the gain header.
// historyLocked: timeHeld and cost cover the fund's ten largest holdings today
// (the free answer). A row of an older filing outside them is marked Pro: a
// dash would say the fund no longer holds it.
// form4: { [ticker]: { count, last: { d, k, s, p } } } — the fund's own
// Form 4 lines (api/guru-form4); a dated badge beside the symbol says the
// count moved inside the quarter, before the next 13F.
export default function HoldingsTable({ positions, prevPositions, returns, cik, exportName, total, locked, timeHeld = null, cost = null, historyLocked = false, form4 = null, guruSlug = null, reportDate = null }) {
  const { t, lang } = useI18n();
  // "since quarter end" names its start date wherever there is room: the
  // column is measured from the report date, not from the filing day
  const sinceDay = fmtDay(reportDate, lang);
  const sinceTitle = sinceDay ? `${t('tips.sinceReport')} ${t('tips.sinceReportFrom').replace('{date}', sinceDay)}` : t('tips.sinceReport');
  // a first line in a security that listed inside this quarter: held before the IPO
  const listedOn = useListedOn();
  const { isPro } = useAuth();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState({ key: 'value', dir: -1 });
  const [showAll, setShowAll] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [expanded, setExpanded] = useState(null);

  const maxWeight = Math.max(0, ...positions.map((p) => p.weight)) || 1;
  const hasPrev = !!prevPositions?.length;

  const rows = useMemo(() => {
    // by security, not by CUSIP: Exxon's number changed in 2026 Q3 and every
    // holder's line read as a new position. The previous counts arrive in this
    // quarter's shares (api/holdings light), so a split is not a purchase.
    const prevShares = new Map();
    const cusipKey = (p) => keyOf({ cusip: p.cusip, putCall: p.putCall });
    for (const p of prevPositions || []) for (const k of new Set([keyOf(p), cusipKey(p)])) prevShares.set(k, (prevShares.get(k) || 0) + (p.shares || 0));
    const ranked = positions.map((p, i) => {
      const prev = prevShares.get(keyOf(p)) ?? prevShares.get(cusipKey(p));
      return {
        ...p,
        rank: i + 1,
        // what the manager did: the change in shares. The change in weight this
        // column showed moves with every price in the book.
        delta: prev > 0 ? ((p.shares - prev) / prev) * 100 : null,
        isNew: hasPrev && !prev,
        preIpo: hasPrev && !prev && !p.putCall && heldBeforeListing(p, reportDate, listedOn),
        // the stock's return and holding time are not the option's
        ret1y: p.putCall ? null : (returns?.[p.ticker]?.ret1y ?? null),
        retYtd: p.putCall ? null : (returns?.[p.ticker]?.retYtd ?? null),
        held: timeHeld && !p.putCall ? (timeHeld[p.cusip]?.quarters ?? 0) : null,
        heldFrom: p.putCall ? null : timeHeld?.[p.cusip]?.dataFrom || null,
        avgBuy: cost && !p.putCall ? (cost[p.cusip]?.avgBuy ?? null) : null,
        gainPct: cost && !p.putCall ? (cost[p.cusip]?.gainPct ?? null) : null,
        needsPro: historyLocked && Boolean(timeHeld) && !p.putCall && !timeHeld[p.cusip],
        openedBeforeData: Boolean(cost?.[p.cusip]?.openedBeforeData),
      };
    });
    const f = filter.trim().toLowerCase();
    const filtered = f
      ? ranked.filter(
          (p) =>
            (p.ticker || '').toLowerCase().includes(f) ||
            (p.issuer || '').toLowerCase().includes(f)
        )
      : ranked;
    const { key, dir } = sort;
    return [...filtered].sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string') return av.localeCompare(bv) * dir;
      return (av - bv) * dir;
    });
  }, [positions, prevPositions, hasPrev, returns, filter, sort, timeHeld, cost, historyLocked, reportDate, listedOn]);

  // free tier sees the top 10 positions only
  const visible = !isPro ? rows.slice(0, 10) : showAll ? rows : rows.slice(0, 100);

  const onSort = (key) =>
    setSort((s) => ({ key, dir: s.key === key ? -s.dir : key === 'ticker' || key === 'issuer' ? 1 : -1 }));

  const onExport = async () => {
    track(EVENTS.export, { kind: 'excel', what: 'holdings' });
    setExporting(true);
    try {
      await exportHoldingsToExcel(positions, returns, exportName || 'holdings.xlsx');
    } finally {
      setExporting(false);
    }
  };

  let cols = hasPrev ? COLS : COLS.filter((c) => c.key !== 'delta');
  if (timeHeld) {
    // sits next to the quarter-over-quarter change: both say how settled a
    // position is
    const at = cols.findIndex((c) => c.key === 'shares');
    cols = [...cols.slice(0, at), { key: 'held', tKey: 'hist.timeHeld' }, ...cols.slice(at)];
  }
  if (cost) {
    // what was probably paid, and what it is worth against that — next to
    // the price-return columns they are read with
    const at = cols.findIndex((c) => c.key === 'ret1y');
    cols = [...cols.slice(0, at), { key: 'avgBuy', tKey: 'table.avgBuy', tip: 'tips.avgBuy' }, { key: 'gainPct', tKey: 'table.gain', tip: 'tips.gain' }, ...cols.slice(at)];
  }

  return (
    <div className="card">
      <div className="table-tools">
        <input
          className="search-input sm"
          style={{ maxWidth: 280 }}
          placeholder={t('table.filter')}
          aria-label={t('table.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <span className="muted small">
          {locked && total > rows.length
            ? `${rows.length} / ${total} ${t('table.showing')}`
            : `${rows.length} ${t('table.showing')}`}
        </span>
        {isPro && (
          <button className="btn ghost" style={{ marginLeft: 'auto' }} onClick={onExport} disabled={exporting}>
            {exporting ? '…' : <><Ico icon={Download} /> {t('table.export')}</>}
          </button>
        )}
      </div>
      <div className="table-wrap">
        {/* On a phone the rank, company and type columns fold under the symbol,
            which stays fixed while value, weight, Δ and the rest scroll (app.css) */}
        <table className="data positions">
          <thead>
            <tr>
              {cols.map((c) => (
                <th
                  key={c.key}
                  className={c.left ? 'l' : ''}
                  data-col={c.key}
                  aria-sort={sort.key === c.key ? (sort.dir === -1 ? 'descending' : 'ascending') : undefined}
                  title={c.key === 'sinceReport' ? sinceTitle : c.tip ? t(c.tip) : undefined}
                >
                  <button type="button" className="th-sort" onClick={() => onSort(c.key)}>
                    {t(c.tKey)}
                    {sort.key === c.key ? (sort.dir === -1 ? ' ↓' : ' ↑') : ''}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((p) => {
              const rowKey = `${p.cusip}|${p.putCall}`;
              return [
                <tr
                  key={rowKey}
                  onClick={() => cik && setExpanded(expanded === rowKey ? null : rowKey)}
                  style={cik ? { cursor: 'pointer' } : undefined}
                  title={cik ? t('table.history') : undefined}
                >
                  <td className="l muted" data-col="rank">
                    {cik ? (expanded === rowKey ? '▾ ' : '▸ ') : ''}
                    {p.rank}
                  </td>
                  <td className="l" data-col="ticker" onClick={(e) => e.stopPropagation()}>
                    {p.ticker ? (
                      <Link
                        // on a guru's page the ticker opens that fund's own
                        // position history; a fund without tracked history
                        // (no time-held figure) and option rows go to the stock
                        to={
                          guruSlug && !p.putCall && p.held > 0
                            ? `/guru/${guruSlug}/${p.ticker}`
                            : `/stock/${p.ticker}?cusip=${p.cusip}`
                        }
                        className="tk-cell"
                        style={{ fontWeight: 700 }}
                      >
                        <TickerLogo ticker={p.ticker} size={28} /> {p.ticker}
                      </Link>
                    ) : (
                      <span className="muted small" title={`${p.issuer} · ${p.cusip}`}>{securityLabel(p).text}</span>
                    )}
                    {/* a Form 4 the fund filed since: the trade's date and side */}
                    {form4?.[p.ticker]?.last && !p.putCall && (() => {
                      const f = form4[p.ticker].last;
                      const side = f.k === 'P' ? 'add' : f.k === 'S' ? 'reduce' : '';
                      const what = t(`ins.code.${f.k}`) !== `ins.code.${f.k}` ? t(`ins.code.${f.k}`) : f.k;
                      return (
                        <span className={`badge plain sm tk ${side}`} style={{ marginLeft: 6 }} title={t('gf4.badgeTip').replace('{what}', what).replace('{date}', f.d)}>
                          {f.k === 'P' ? '▲' : f.k === 'S' ? '▼' : '•'} {shortDay(f.d, lang)}
                        </span>
                      );
                    })()}
                    {/* option rows say so next to the symbol; share rows need no label */}
                    {p.putCall && (
                      <span className="badge type" style={{ marginLeft: 6 }}>
                        {/put/i.test(p.putCall) ? 'Put' : 'Call'}
                      </span>
                    )}
                    {/* the company column is hidden on a phone, so its name is drawn
                        under the ticker there; from CSS (attr()), not as text, or
                        every reader without the stylesheet (screen readers, search
                        engines, copy and paste) got the name twice */}
                    <span
                      className="only-narrow muted small"
                      aria-hidden="true"
                      data-text={`${displayCompany(p.coName || p.issuer).short}${p.putCall ? ` · ${/put/i.test(p.putCall) ? 'Put' : 'Call'}` : ''}`}
                    />
                  </td>
                  <td className="l" data-col="issuer" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    <CompanyName name={p.coName || p.issuer} />
                  </td>
                  <td className="num" data-col="value">
                    {fmtMoney(p.value)}
                    {p.putCall && (
                      <span className="muted small" title={t('tips.notional')}> {t('opt.nominalShort')}</span>
                    )}
                  </td>
                  <td className="num" data-col="weight">
                    {fmtPct(p.weight, { sign: false, digits: 2 })}
                    <span className="wbar-track">
                      <i style={{ width: `${Math.min(100, (p.weight / maxWeight) * 100)}%` }} />
                    </span>
                  </td>
                  {hasPrev && (
                    <td className={`num ${deltaClass(p.delta)}`} data-col="delta">
                      {p.preIpo ? (
                        <span className="badge plain" title={t('manager.preIpoTip')}>{t('manager.preIpoBadge')}</span>
                      ) : p.isNew ? (
                        <span className="badge type">{t('manager.newBadge')}</span>
                      ) : (
                        p.delta === 0 ? <span className="muted">{t('table.unchanged')}</span> : fmtPct(p.delta, { digits: 1 })
                      )}
                    </td>
                  )}
                  {timeHeld && (
                    <td className="num">
                      {guruSlug && p.ticker && p.held > 0 ? (
                        <Link to={`/guru/${guruSlug}/${p.ticker}`} onClick={(e) => e.stopPropagation()}>
                          {timeHeldLabel(p.held, lang, { dataFrom: p.heldFrom })}
                        </Link>
                      ) : p.needsPro ? (
                        <span className="muted">Pro</span>
                      ) : (
                        timeHeldLabel(p.held, lang, { dataFrom: p.heldFrom }) || '—'
                      )}
                    </td>
                  )}
                  <td className="num" data-col="shares">
                    {/* a note's column is its principal in dollars (13F "PRN") */}
                    {p.prn ? (
                      <span data-prn title={t('tips.principal')}>{fmtMoney(p.shares)} <span className="muted small">{t('table.principal')}</span></span>
                    ) : (
                      fmtNum(p.shares)
                    )}
                  </td>
                  {cost && (
                    <td className="num" data-col="avgBuy" title={p.openedBeforeData ? t('pair.openedBeforeData') : undefined}>
                      {p.avgBuy != null ? `${fmtPx(p.avgBuy)}${p.openedBeforeData ? '*' : ''}` : p.needsPro ? <span className="muted">Pro</span> : '—'}
                    </td>
                  )}
                  {cost && (
                    <td className={`num ${deltaClass(p.gainPct)}`} data-col="gainPct">{p.needsPro ? <span className="muted">Pro</span> : fmtPct(p.gainPct)}</td>
                  )}
                  <td className={`num ${deltaClass(p.ret1y)}`} data-col="ret1y">{fmtPct(p.ret1y)}</td>
                  <td className={`num ${deltaClass(p.retYtd)}`} data-col="retYtd">{fmtPct(p.retYtd)}</td>
                  <td className={`num ${deltaClass(p.sinceReport)}`} data-col="sinceReport" title={sinceTitle}>{fmtPct(p.sinceReport)}</td>
                </tr>,
                cik && expanded === rowKey ? (
                  <tr key={`${rowKey}-hist`}>
                    <td colSpan={cols.length} className="l" style={{ background: 'var(--surface-alt)' }}>
                      <HistoryPanel cik={cik} cusip={p.cusip} type={p.putCall ? p.putCall.toLowerCase() : ''} t={t} />
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      </div>
      {!isPro && (locked || rows.length > 10) && (
        <ProGate
          remaining={locked && total > rows.length ? total - rows.length : rows.length - 10}
          unit={t('paywall.unit.positions')}
          note={t('table.lockedNote').replace('{n}', String(Math.max(total - rows.length, rows.length - 10)))}
        />
      )}
      {isPro && !showAll && rows.length > 100 && (
        <button className="btn ghost mt16" onClick={() => setShowAll(true)}>
          {t('common.all')} ({rows.length})
        </button>
      )}
    </div>
  );
}
