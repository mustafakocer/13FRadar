import { Link } from 'react-router-dom';
import { TriangleAlert } from 'lucide-react';
import { useI18n } from '../i18n.jsx';
import { quarterLabel } from '../lib/format.js';
import Ico from './Ico.jsx';

const longDay = (iso, lang) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString(lang === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '—');

// Why the newest portfolio on a fund page is not the newest quarter
// (api/_lib/filingStatus.js): the fund files notices now and another manager
// reports its positions, or the deadline passed with nothing filed.
export default function FilingStatus({ status, cik }) {
  const { t, lang } = useI18n();
  if (!status) return null;
  const text = t(`manager.status.${status.kind}`)
    .replace('{q}', quarterLabel(status.period))
    .replace('{d}', longDay(status.filingDate, lang))
    .replace('{deadline}', longDay(status.deadline, lang))
    .replace('{last}', quarterLabel(status.lastReport));
  const by = status.reportedBy || [];
  return (
    <div className="card" style={{ background: 'var(--surface-alt)', borderColor: 'var(--border-strong)', marginBottom: 16 }} data-filing-status={status.kind}>
      <span className="small">
        <Ico icon={TriangleAlert} size={14} /> {text}
        {by.length > 0 && (
          <>
            {' '}{t('manager.status.reportedBy')}{' '}
            {by.map((m, i) => (
              <span key={`${m.cik || ''}${m.name}`}>
                {i > 0 && ', '}
                {m.path ? <Link to={m.path} style={{ textDecoration: 'underline' }}>{m.name}</Link> : m.name}
              </span>
            ))}
            {/\.$/.test(by[by.length - 1].name) ? '' : '.'}
          </>
        )}
        {status.acc && (
          <>
            {' '}
            <a href={`https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${status.acc.replace(/-/g, '')}/`} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>{t('manager.status.source')} ↗</a>
          </>
        )}
      </span>
    </div>
  );
}
