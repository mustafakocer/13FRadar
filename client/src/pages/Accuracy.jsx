import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { api } from '../lib/api.js';
import { useI18n } from '../i18n.jsx';
import { useSeo } from '../seo.jsx';
import { fmtMoney, fmtNum, fmtPct, quarterLabel } from '../lib/format.js';
import { breadcrumbs } from '../lib/seoTemplates.js';
import { article } from '../lib/jsonld.js';
import AnswerBox from '../components/AnswerBox.jsx';
import { Disclaimer } from '../components/Faq.jsx';
import Ico from '../components/Ico.jsx';

const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? '');
const longDate = (iso, lang) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString(lang === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '—');
const filingUrl = (cik, acc) => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${String(acc).replace(/-/g, '')}/`;

// /accuracy — how the site's numbers were checked against the SEC filings and
// what did not match, from client/public/data-accuracy.json
// (api/_lib/accuracy.js). Nothing here is written by hand but the limits: a
// night that finds a difference shows it.
export default function Accuracy() {
  const { t, lang } = useI18n();
  const q = useQuery({ queryKey: ['data-accuracy'], queryFn: api.dataAccuracy, staleTime: 60 * 60 * 1000 });
  const d = q.data;
  const g = d?.gurus;
  const u = d?.universe;
  const day = d?.updatedAt?.slice(0, 10) || null;
  const answer = d
    ? fill(t('acc.answer'), { ok: fmtNum(g.ok), checked: fmtNum(g.checked), lines: fmtNum(g.lines), within: fmtNum(u.within1), compared: fmtNum(u.compared), pct: fmtPct((u.within1 / u.compared) * 100, { sign: false }), q: quarterLabel(d.quarter), day: longDate(day, lang) })
    : null;
  useSeo(
    useMemo(
      () => ({
        title: `${t('acc.title')} | Fundocap`,
        description: answer ? answer.slice(0, 155) : undefined,
        answer,
        path: '/accuracy',
        dateModified: day,
        jsonLd: d ? [article({ headline: t('acc.title'), description: answer, lang, path: '/accuracy', datePublished: day, dateModified: day }), breadcrumbs(lang, [[t('acc.title'), '/accuracy']])] : [],
      }),
      [lang, d, answer, day] // eslint-disable-line react-hooks/exhaustive-deps
    )
  );
  if (q.isLoading) return <div className="loading"><div className="spinner" />{t('common.loading')}</div>;
  if (!d) return <div className="error-box">{t('common.error')}</div>;

  const gurus = Object.entries(g.byCik)
    .map(([cik, r]) => ({ cik, ...r }))
    .sort((a, b) => Number(Boolean(a.ok && !a.error)) - Number(Boolean(b.ok && !b.error)) || String(a.name).localeCompare(String(b.name)));
  return (
    <div>
      <div className="page-head">
        <div>
          <h1><Ico icon={ShieldCheck} size={22} /> {t('acc.title')}</h1>
          <div className="sub">{t('acc.sub')} · {longDate(day, lang)}</div>
        </div>
      </div>
      <AnswerBox text={answer} />

      <div className="grid grid-3">
        <div className="card stat-card">
          <span className="stat-label">{t('acc.gurus')}</span>
          <span className="stat-value">{fmtNum(g.ok)} / {fmtNum(g.checked)}</span>
          <span className="stat-sub">{fill(t('acc.gurusSub'), { lines: fmtNum(g.lines), bad: fmtNum(g.bad) })}</span>
        </div>
        <div className="card stat-card">
          <span className="stat-label">{t('acc.universe')}</span>
          <span className="stat-value">{fmtPct((u.within1 / u.compared) * 100, { sign: false })}</span>
          <span className="stat-sub">{fill(t('acc.universeSub'), { within: fmtNum(u.within1), compared: fmtNum(u.compared), exact: fmtNum(u.exact) })}</span>
        </div>
        <div className="card stat-card">
          <span className="stat-label">{t('acc.open')}</span>
          <span className="stat-value">{fmtNum(u.byKind.review || 0)}</span>
          <span className="stat-sub">{fill(t('acc.openSub'), { off: fmtNum(u.off), explained: fmtNum(u.off - (u.byKind.review || 0)) })}</span>
        </div>
      </div>

      <div className="card mt16">
        <h3>{t('acc.how')}</h3>
        <ul>
          {['acc.how1', 'acc.how2', 'acc.how3', 'acc.how4'].map((k) => <li key={k}>{t(k)}</li>)}
        </ul>
        <h3 className="mt16">{t('acc.limits')}</h3>
        <ul>
          {['acc.limit1', 'acc.limit2', 'acc.limit3', 'acc.limit4'].map((k) => <li key={k}>{t(k)}</li>)}
        </ul>
      </div>

      {u.list.length > 0 && (
        <div className="card mt16">
          <h3>{t('acc.offTitle')}</h3>
          <p className="muted small">{fill(t('acc.offNote'), { noTotal: fmtNum(u.noTotal), older: fmtNum(u.older) })}</p>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th className="l">{t('screen.manager')}</th><th>{t('acc.table')}</th><th>{t('acc.declared')}</th><th>{t('acc.diff')}</th><th className="l">{t('acc.why')}</th></tr></thead>
              <tbody>
                {u.list.map((r) => (
                  <tr key={r.cik}>
                    <td className="l"><Link to={`/manager/${r.cik}`} style={{ fontWeight: 700 }}>{r.name}</Link></td>
                    <td className="num">{fmtMoney(r.aum)}</td>
                    <td className="num">{fmtMoney(r.declared)}</td>
                    <td className="num">{Math.abs(r.diffPct) > 1000 ? '>1000%' : fmtPct(r.diffPct)}</td>
                    <td className="l"><a href={filingUrl(r.cik, r.acc)} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>{t(`acc.k.${r.kind}`)} ↗</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card mt16">
        <h3>{t('acc.fundTitle')}</h3>
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th className="l">{t('screen.manager')}</th><th className="l">{t('hist.quarter')}</th><th>{t('acc.lines')}</th><th>{t('acc.table')}</th><th className="l">{t('acc.checked')}</th><th className="l">{t('cal.status')}</th></tr></thead>
            <tbody>
              {gurus.map((r) => (
                <tr key={r.cik}>
                  <td className="l"><Link to={`/manager/${r.cik}`} style={{ fontWeight: 700 }}>{r.name}</Link></td>
                  <td className="l">{r.reportDate ? quarterLabel(r.reportDate) : '—'}</td>
                  <td className="num">{r.lines != null ? fmtNum(r.lines) : '—'}</td>
                  <td className="num">{r.total != null ? fmtMoney(r.total) : '—'}</td>
                  <td className="l muted">{r.checkedAt || '—'}</td>
                  <td className="l">
                    {r.acc ? (
                      <a href={filingUrl(r.cik, r.acc)} target="_blank" rel="noopener noreferrer" className={`badge ${r.ok && !r.error ? 'info' : 'plain'}`}>{t(r.error ? 'acc.s.unread' : r.ok ? 'acc.s.ok' : 'acc.s.off')} ↗</a>
                    ) : <span className="badge plain">{t('acc.s.unread')}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <Disclaimer />
    </div>
  );
}
