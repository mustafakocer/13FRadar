import { Link } from 'react-router-dom';
import { useI18n } from '../i18n.jsx';
import Logo from './Logo.jsx';
import { cdnEnabled } from './TickerLogo.jsx';
import { LEGAL } from '../content/registry.js';
import { CONTACT_EMAIL } from '../content/legal.js';
import { useSplitsStatus } from '../hooks/useSplitsStatus.js';
import { reopenConsent } from '../lib/consent.js';
import { tagsConfigured } from '../lib/tags.js';

const EXPLORE = [
  ['/gurus', 'nav.gurus'],
  ['/filers', 'filers.title'],
  ['/consensus', 'nav.consensus'],
  ['/screen', 'nav.screen'],
  ['/insiders/cluster', 'landing.ins.tab.cluster'],
  ['/insiders/csuite', 'landing.ins.tab.csuite'],
  ['/insiders/penny', 'landing.ins.tab.penny'],
  ['/congress', 'cg.title'],
  ['/filings', 'filings.title'],
];
const LEARN = [
  ['/guides/what-is-13f', '/rehber/13f-nedir', 'guide.what'],
  ['/guides/how-to-read-form-4', '/rehber/form-4-nasil-okunur', 'guide.form4'],
  ['/guides/13f-limitations', '/rehber/13f-sinirlari', 'guide.limits'],
  ['/guides/best-13f-trackers', '/rehber/en-iyi-13f-takip-araclari', 'guide.best'],
  ['/guides/data-sources-and-methodology', '/rehber/veri-kaynaklari-ve-yontem', 'home.methodology'],
];
const RANKINGS = [
  ['/rankings/most-bought', 'rank.mostBought'],
  ['/rankings/most-sold', 'rank.mostSold'],
  ['/rankings/consensus', 'rank.consensus'],
  ['/rankings/conviction', 'rank.conviction'],
  ['/rankings/options', 'rank.options'],
];

export default function Footer() {
  const { t, lang } = useI18n();
  // the day the stock-split table last changed (scripts/build-splits.mjs)
  const splitsDay = useSplitsStatus()?.dataChangedAt;
  const splitsDate = splitsDay ? new Date(`${splitsDay}T00:00:00Z`).toLocaleDateString(lang === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: lang === 'tr' ? '2-digit' : 'short', year: 'numeric', timeZone: 'UTC' }) : null;
  return (
    <footer className="site-footer no-print">
      <nav aria-label={t('a11y.footer')}>
        <div>
          <b>{t('footer.learn')}</b>
          {LEARN.map(([en, tr, k]) => (
            <Link key={k} to={lang === 'tr' ? tr : en}>{t(k)}</Link>
          ))}
          <Link to="/accuracy">{t('acc.title')}</Link>
          <Link to="/calendar">{t('cal.title')}</Link>
          <Link to="/reports">{t('rep.indexSub')}</Link>
        </div>
        <div>
          <b>{t('footer.explore')}</b>
          {EXPLORE.map(([to, k]) => (
            <Link key={to} to={to}>{t(k)}</Link>
          ))}
        </div>
        <div>
          <b>{t('footer.rankings')}</b>
          {RANKINGS.map(([to, k]) => (
            <Link key={to} to={to}>{t(k)}</Link>
          ))}
        </div>
        <div>
          <b>Fundocap</b>
          <Link to="/pricing">{t('nav.pricing')}</Link>
          <Link to="/report">{t('nav.report')}</Link>
          <Link to="/compare">{t('nav.compare')}</Link>
          <Link to="/match">{t('match.footer')}</Link>
          {LEGAL.map((l) => (
            <Link key={l.id} to={l.paths[lang]} data-legal-link={l.id}>{l.title[lang]}</Link>
          ))}
          <a href={`mailto:${CONTACT_EMAIL}`}>{t('footer.contact')}</a>
          {tagsConfigured() && (
            <a href="#cookies" onClick={(e) => { e.preventDefault(); reopenConsent(); }} data-consent-prefs>{t('consent.prefs')}</a>
          )}
        </div>
      </nav>
      <div className="footer-brand">
        {/* lowercase via .footer-brand; see .brand in app.css */}
        <Logo size={18} /> <span>Fundo<span className="dot">cap</span></span>
      </div>
      <p className="muted small">{t('footer.disclaimer')}</p>
      {cdnEnabled() && <p className="muted small">{t('footer.logos')} <a href="https://brandfetch.com" rel="noopener nofollow" target="_blank">Brandfetch</a></p>}
      <p className="muted small">{t('footer.sources')}</p>
      {splitsDate && <p className="muted small" data-splits-date={splitsDay}>{t('footer.splits').replace('{d}', splitsDate)}</p>}
      <p className="muted small">© {new Date().getFullYear()} Fundocap</p>
    </footer>
  );
}
