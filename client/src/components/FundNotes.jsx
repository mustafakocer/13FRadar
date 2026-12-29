import { Link } from 'react-router-dom';
import { Info } from 'lucide-react';
import { useI18n } from '../i18n.jsx';
import { quarterLabel } from '../lib/format.js';
import Ico from './Ico.jsx';

// What a reader has to know about whose book this is: the person in the
// fund's name no longer runs it, or the book moved to (came from) another
// filer (api/_lib/gurus.js `leadership`, `successor`).
export default function FundNotes({ leadership, lineage }) {
  const { t, lang } = useI18n();
  const who = leadership?.[lang] || null;
  if (!who && !lineage) return null;
  const move = (dir) => {
    const x = lineage?.[dir];
    if (!x) return null;
    const [before, after] = t(`manager.lineage.${dir}`).replace('{q}', quarterLabel(x.period)).split('{name}');
    return (
      <span data-lineage={dir}>
        {before}
        <Link to={x.path} style={{ textDecoration: 'underline' }}>{x.name}</Link>
        {after}
      </span>
    );
  };
  return (
    <p className="muted small" style={{ margin: '0 0 16px' }} data-fund-notes>
      <Ico icon={Info} size={14} /> {who} {move('to')} {move('from')}
    </p>
  );
}
