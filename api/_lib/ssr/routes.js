import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { invoke, withBudget } from './invoke.js';
import managerHandler from '../../_handlers/manager.js';
import holdingsHandler from '../../_handlers/holdings.js';
import changesHandler from '../../_handlers/changes.js';
import stockHandler from '../../_handlers/stock.js';
import guruStocksHandler from '../../_handlers/guru-stocks.js';
import slugHandler from '../../_handlers/slug.js';
import guruHistoryHandler from '../../_handlers/guru-history.js';
import guruPerformanceHandler from '../../_handlers/guru-performance.js';
import calendarHandler from '../../_handlers/calendar.js';
import emergingHandler from '../../_handlers/emerging.js';
import reportHandler from '../../_handlers/report.js';
import relatedHandler from '../../_handlers/related.js';
import insiderFeedHandler from '../../_handlers/insider-feed.js';
import plansHandler from '../../_handlers/plans.js';
import { congressCommittee as congressCommitteeHandler, congressMember as congressMemberHandler, congressOverview as congressHandler } from '../../_handlers/congress.js';
import { inFilingSeason } from '../calendar.js';
import { contentByPath } from '../../../client/src/content/registry.js';
import { cikForSlug, resolveSlug, filerPath } from '../slugs.js';
import { URL_SYMBOL_SRC } from '../urlSymbol.js';
import { knownSymbol, priceUnavailable } from '../priceSnapshot.js';
import { guruStock } from '../guruStocks.js';
import { withCompanyName } from '../companyNames.js';
import { filingsHead } from '../../../client/src/lib/filingsHead.js';
import { RANKING_ROWS } from '../../../client/src/lib/rankingKinds.js';
import { consensusLite } from '../../../client/src/lib/consensusLite.js';

const require = createRequire(import.meta.url);
// A static data file, read from the deployment's built site first
// (client/dist/<name>, the very file the browser fetches as /<name>, and
// bundled into this function by vercel.json includeFiles) and only then from
// client/public (tests, local runs). The old require() of a path in a
// variable was never traced into the function bundle: production read
// nothing and the home page's server HTML fell back to "9.000+" while the
// browser then showed the file's count.
const staticCache = new Map();
export function readStatic(name, roots = [path.join(process.cwd(), 'client', 'dist'), path.join(process.cwd(), 'client', 'public'), path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../client/public')]) {
  if (staticCache.has(name)) return staticCache.get(name);
  for (const dir of roots) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      staticCache.set(name, v);
      return v;
    } catch {
      // next root
    }
  }
  return null;
}
const json = (file) => {
  const name = path.basename(file);
  return readStatic(name) ?? (() => {
    try {
      return require(file);
    } catch {
      return null;
    }
  })();
};
// Static files written by the GitHub Actions (same files the client fetches).
const staticConsensus = () => json('../../../client/public/consensus.json');
const staticActivity = () => json('../../../client/public/guru-activity.json');
const staticActivityQuarter = (q) => (/^\d{4}-\d{2}-\d{2}$/.test(String(q || '')) ? json(`../../../client/public/guru-activity-${q}.json`) : null);
const staticTeaser = () => json('../../../client/public/insiders-teaser.json');
const staticReturns = () => json('../../../client/public/returns.json');
const staticSummary = () => json('../../../client/public/universe-summary.json');
const staticStocks = () => json('../../../client/public/stocks.json');
const staticGuruCards = () => json('../../../client/public/guru-cards.json');
// FILINGS_FILE points the offline tests at a fixture feed; production reads
// the file the daily Action writes, and renders nothing when it is absent.
const staticFilings = () => {
  const override = process.env.FILINGS_FILE;
  if (!override) return json('../../../client/public/filings.json');
  try {
    return JSON.parse(fs.readFileSync(override, 'utf8'));
  } catch {
    return null;
  }
};

// CDN cache policy per page kind — the ISR equivalent for a Vite app.
export const CACHE = {
  hour: 's-maxage=3600, stale-while-revalidate=86400',
  day: 's-maxage=86400, stale-while-revalidate=604800',
  none: 'no-store',
};

const ok = (r) => (r && r.status === 200 && r.body && !r.body.error ? r.body : null);

// Page weight. The dehydrated state is most of a page's HTML, so a seed
// carries what the page renders and not the file it came from:
//   returns.json   the render reads the whole table, the HTML keeps the
//                  symbols it looked up (entry-server.jsx `accessed`); the
//                  browser fetches the file when it needs another one
//   consensus.json without `updates` everywhere but the consensus page
//   filings.json   the first rows and the totals (loadFilings)
// tests/page-weight.test.mjs holds the pages to a byte budget.
const returnsSeed = () => {
  const r = staticReturns();
  return r ? [['static-returns-seed'], r.returns || {}, { accessed: true }] : null;
};
const liteSeed = (c) => [['consensus-lite'], consensusLite(c)];

async function loadHome() {
  const seeds = [];
  const c = staticConsensus();
  if (c) seeds.push(liteSeed(c));
  const t = staticTeaser();
  if (t) seeds.push([['insiders-teaser'], t]);
  const r = returnsSeed();
  if (r) seeds.push(r);
  const s = staticSummary();
  if (s) seeds.push([['universe-summary'], s]);
  const g = staticGuruCards();
  if (g) seeds.push([['guru-cards'], g]);
  return seeds;
}

async function loadManager({ cik, slug, kind, segment = 'portfolio' }) {
  const tail = segment === 'portfolio' ? '' : `/${segment}`;
  const seeds = [];
  if (slug) {
    const hit = resolveSlug(slug);
    if (!hit) return { seeds, status: 404 };
    const e = hit.entry;
    if (kind && e.kind !== kind && !(kind === 'filer' && e.kind === 'guru')) return { seeds, status: 404 };
    // A slug we used to link to is sent to the one that exists, under the
    // section the entry actually belongs to.
    if (hit.alias || (kind === 'filer' && e.kind === 'guru')) {
      return { redirect: `/${e.kind === 'guru' ? 'guru' : 'filer'}/${hit.canonical}${tail}`, status: 301 };
    }
    cik = e.cik;
    seeds.push([['slug', slug], { ...e, slug }]);
  } else if (cik) {
    // numeric route: 301 to the stored slug so one URL carries the ranking
    const canonical = filerPath(cik);
    if (!canonical.startsWith('/manager/')) return { redirect: `${canonical}${tail}`, status: 301 };
  }
  const mgr = ok(await withBudget(invoke(managerHandler, { cik }), 8000));
  // EDGAR did not answer in time (or does not know the CIK): not proof that
  // the fund is gone, so the fund page is still rendered for the browser to
  // fill in — `transient` keeps ssr.js from swapping in the not-found page.
  if (!mgr) return { seeds, status: 404, transient: true };
  seeds.push([['manager', cik], mgr]);
  // the newest valid filing (a misfiled newest one is skipped: pageFiling)
  const acc = mgr.defaultAcc || mgr.filings?.[0]?.acc;
  if (acc) {
    // free tier: top 10 rows + true totals (isPro is false on the server)
    // Usually answered from the stored snapshot in a few milliseconds; the
    // budget only binds when a filing newer than the snapshot has to be read.
    const hold = ok(await withBudget(invoke(holdingsHandler, { cik, acc }), 9000));
    if (hold) seeds.push([['holdings', cik, acc, false], hold]);
    // what the filing bought and sold, so the FAQ answers in the HTML: a
    // curated guru answers from its stored history in milliseconds; another
    // filer reads EDGAR on a short leash (the client fills it in)
    const ch = ok(await withBudget(invoke(changesHandler, { cik, acc }), 2500));
    if (ch) seeds.push([['changes', cik, acc, false], ch]);
    // The previous quarter (for the change arrows) is always an EDGAR read
    // and used to cost the render up to six more seconds; the client fetches
    // it after hydration and the arrows fill in.
  }
  // returns/consensus are only used by the holdings tab and are fetched by
  // the client — keeping them out trims ~40 KB from every guru page
  const h = await invoke(guruHistoryHandler, { cik });
  if (h.status === 200) seeds.push([['guru-history', cik, false], h.body]);
  // the header's one-year figure is the chained 13F return and nothing
  // else, so it has to be in the HTML (a curated guru only; a file read).
  // The quarter-by-quarter rows stay out: no part of the page reads them.
  if (mgr.kind === 'guru') {
    const pf = await invoke(guruPerformanceHandler, { cik });
    if (pf.status === 200 && pf.body?.horizons) {
      const { periods: _periods, ...lean } = pf.body;
      seeds.push([['guru-performance', cik], lean]);
    }
  }
  const rel = await invoke(relatedHandler, { cik });
  if (rel.status === 200) seeds.push([['related', cik], rel.body]);
  return { seeds };
}

async function loadGuruTicker({ slug, ticker }) {
  const hit = resolveSlug(slug);
  if (!hit || hit.entry.kind !== 'guru') return { seeds: [], status: 404 };
  if (hit.alias) return { redirect: `/guru/${hit.canonical}/${ticker}`, status: 301 };
  const e = hit.entry;
  const seeds = [[['slug', slug], { ...e, slug }]];
  const p = await invoke(guruHistoryHandler, { cik: e.cik, ticker });
  if (p.status !== 200) return { seeds, status: 404 };
  seeds.push([['guru-ticker', e.cik, ticker, false], p.body]);
  return { seeds };
}

// A stock page's status is decided by whether the symbol is ours to serve,
// never by whether a quote provider answered. The quote handler answers 200
// within its own budget (a live quote, the last one seen, the nightly close,
// or an empty price block), so the only 404 is a symbol no committed dataset
// has ever carried and no provider knows. Tying the status to the provider
// chain is what made every /stock/* URL a soft 404 on a throttled day.
async function loadStock({ ticker, cusip }) {
  const seeds = [];
  const stock = ok(await withBudget(invoke(stockHandler, { ticker }), 8000));
  const priced = stock?.price?.price != null;
  if (!priced && !knownSymbol(ticker) && !guruStock({ ticker, cusip })) return { seeds, status: 404 };
  seeds.push([['stock', ticker], stock || withCompanyName(priceUnavailable(ticker), ticker)]);
  const c = staticConsensus();
  if (c) seeds.push(liteSeed(c));
  // The guru standing is the free hook and the answer an assistant quotes, so
  // it has to be in the HTML rather than arrive after hydration. Anonymous
  // render = the free payload, which is what the CDN may keep.
  const g = ok(await invoke(guruStocksHandler, { ticker, ...(cusip ? { cusip } : {}) }));
  if (g?.available) seeds.push([['guru-stock', cusip || ticker], g]);
  return { seeds };
}

async function loadConsensus({ full = false } = {}) {
  const seeds = [];
  const c = staticConsensus();
  if (c) seeds.push(full ? [['consensus'], c] : liteSeed(c));
  const s = staticStocks();
  if (s) seeds.push([['stocksUniverse'], { ...s, rows: (s.rows || []).slice(0, 60) }]);
  return seeds;
}

// The consensus page itself: the static file above plus the per-security
// table its default segment renders, under the exact key the unfiltered page
// asks for — a seed only counts when the key matches.
async function loadConsensusPage() {
  // the one page that reads the per-fund cards, so the one that gets them
  const seeds = await loadConsensus({ full: true });
  // the universe tab and its meta description state the number of 13F filers
  const s = staticSummary();
  if (s) seeds.push([['universe-summary'], s]);
  const g = ok(await invoke(guruStocksHandler, { limit: '500' }));
  if (g?.available) seeds.push([['guru-stocks', 500, '', '', 0, 0], g]);
  const o = ok(await invoke(guruStocksHandler, { view: 'options' }));
  if (o?.available) seeds.push([['guru-options'], o]);
  return seeds;
}

// /report renders its whole table from the activity pivot, so that file has to
// be seeded or the page ships empty to crawlers. An older quarter (?q=) lives
// in its own file and is seeded under the key the page asks for, so its rows
// — and its coverage line — are in the HTML too, not fetched after hydration.
async function loadReport({ quarter } = {}) {
  const seeds = await loadConsensus();
  const a = staticActivity();
  if (a) seeds.push([['guru-activity'], a]);
  if (quarter && a?.quarters?.includes(quarter) && quarter !== a.quarters[0]) {
    const q = staticActivityQuarter(quarter);
    if (q) seeds.push([['guru-activity', quarter], q]);
  }
  return seeds;
}

async function loadGurus() {
  const r = ok(await invoke(slugHandler, { kind: 'guru' }));
  return r ? [[['gurus'], r]] : [];
}
async function loadFilers({ letter }) {
  const r = ok(await invoke(slugHandler, { letter }));
  return r ? [[['filers', letter], r]] : [];
}
async function loadRankings({ kind } = {}) {
  const seeds = await loadConsensus();
  const r = returnsSeed();
  if (r) seeds.push(r);
  // The ranked table, so a crawler sees the whole list rather than the
  // thirty public rows — cut to the rows this ranking lists, under a key of
  // its own (the page falls back to the table's key for any other question).
  const g = ok(await invoke(guruStocksHandler, { limit: '300' }));
  const rowsOf = RANKING_ROWS[kind];
  if (g?.available && rowsOf) seeds.push([['guru-stocks-ranking', kind], { ...g, stocks: (g.stocks || []).filter(rowsOf) }]);
  else if (g?.available) seeds.push([['guru-stocks', 300, '', '', 0, 0], g]);
  const o = ok(await invoke(guruStocksHandler, { view: 'options' }));
  if (o?.available) seeds.push([['guru-options'], o]);
  return seeds;
}

// The stock screener asks for a bigger page than the ranking pages do, and a
// seed only counts when its key matches exactly.
async function loadStockScreen() {
  const seeds = [];
  const r = returnsSeed();
  if (r) seeds.push(r);
  const g = ok(await invoke(guruStocksHandler, { limit: '500' }));
  if (g?.available) seeds.push([['guru-stocks', 500, '', '', 0, 0], g]);
  return seeds;
}

async function loadFilings() {
  // the rows the page opens on and the feed's totals, not the whole feed
  const f = staticFilings();
  return f ? [[['filings-head'], filingsHead(f)]] : [];
}

async function loadCalendar() {
  const r = await invoke(calendarHandler, {});
  return r.status === 200 ? [[['calendar'], r.body]] : [];
}
async function loadAccuracy() {
  const a = json('../../../client/public/data-accuracy.json');
  return a ? [[['data-accuracy'], a]] : [];
}
async function loadEmerging() {
  const r = await invoke(emergingHandler, {});
  return r.status === 200 ? [[['emerging'], r.body]] : [];
}

// The Congress page and a member's page: the same bodies the browser asks
// for, under the same keys, so the tables are in the HTML.
async function loadCongress() {
  const r = await invoke(congressHandler, {});
  return r.status === 200 ? [[['congress'], r.body]] : [];
}
async function loadCongressMember({ slug }) {
  const r = await invoke(congressMemberHandler, { slug });
  if (r.status !== 200) return { seeds: [], status: 404 };
  return { seeds: [[['congress-member', slug], r.body]] };
}

async function loadCongressCommittee({ slug }) {
  const r = await invoke(congressCommitteeHandler, { slug });
  if (r.status !== 200) return { seeds: [], status: 404 };
  return { seeds: [[['congress-committee', slug], r.body]] };
}

async function loadReports({ id }) {
  if (!id) {
    const r = await invoke(reportHandler, {});
    return r.status === 200 ? [[['reports'], r.body]] : [];
  }
  const r = await invoke(reportHandler, { id });
  if (r.status !== 200) return { seeds: [], status: 404 };
  return { seeds: [[['report', id], r.body]] };
}

async function loadTeaserOnly() {
  const t = staticTeaser();
  return t ? [[['insiders-teaser'], t]] : [];
}

// The insider page's free preview — the cards and the first rows of the
// tab — under the exact key a signed-out reader's query uses ({ tab } and
// nothing else), so the rows are in the HTML and hydrate in place.
const INSIDER_TABS = ['latest', 'ceo', 'cfo', 'cluster', 'penny', 'sells'];
async function loadInsiders({ tab }) {
  const seeds = await loadTeaserOnly();
  const t = INSIDER_TABS.includes(tab) ? tab : 'latest';
  const f = ok(await withBudget(invoke(insiderFeedHandler, { tab: t }), 6000));
  if (f) seeds.push([['insider-feed', { tab: t }], f]);
  return seeds;
}

// The compare page's sample — two curated funds a signed-out reader sees —
// under the free keys the page asks for, so the overlap table is in the
// HTML. The stock tab is not the default and is fetched after hydration.
const COMPARE_SAMPLE = ['0001067983', '0001709323'];
async function loadCompare() {
  // (no returns: only the stock tab reads them, and it is not the default)
  const seeds = [];
  await Promise.all(
    COMPARE_SAMPLE.map(async (cik) => {
      const mgr = ok(await withBudget(invoke(managerHandler, { cik }), 6000));
      if (!mgr) return;
      seeds.push([['manager', cik], mgr]);
      const acc = mgr.filings?.[0]?.acc;
      if (!acc) return;
      const hold = ok(await withBudget(invoke(holdingsHandler, { cik, acc }), 6000));
      if (hold) seeds.push([['holdings', cik, acc, false], hold]);
    })
  );
  return seeds;
}

// The price this visitor pays, in its currency, in the HTML — the answer
// depends on the country, so the page is not CDN-cached.
async function loadPricing({ _country } = {}) {
  const p = ok(await withBudget(invoke(plansHandler, {}, { 'x-vercel-ip-country': _country || '' }), 7000));
  const s = staticSummary();
  return [...(p ? [[['plans'], p]] : []), ...(s ? [[['universe-summary'], s]] : [])];
}

// The counts a page states in its title or description, so they are in the
// HTML rather than a number typed into the source: the 13F universe's size
// (/screen) and the tracked superinvestors (/match).
async function loadSummaryOnly() {
  const s = staticSummary();
  return s ? [[['universe-summary'], s]] : [];
}
async function loadGuruCoverage() {
  const c = staticConsensus()?.coverage;
  return c ? [[['guru-coverage'], c]] : [];
}

// Public routes rendered on the server. Anything else renders the shell
// (client-only pages) with a no-store header.
export const ROUTES = [
  { kind: 'home', re: /^\/$/, load: loadHome, cache: 'hour' },
  // A fund's sub-pages are the fixed words after its slug; they are matched
  // before the guru × ticker route, whose last segment is a symbol.
  { kind: 'manager', re: /^\/manager\/(\d{1,10})(?:\/(changes|mix|history|backtest))?$/, params: (m) => ({ cik: m[1].padStart(10, '0'), segment: m[2] || 'portfolio' }), load: loadManager, cache: 'day' },
  { kind: 'guru', re: /^\/guru\/([a-z0-9-]{1,120})(?:\/(changes|mix|history|backtest))?$/, params: (m) => ({ slug: m[1], kind: 'guru', segment: m[2] || 'portfolio' }), load: loadManager, cache: 'day' },
  { kind: 'guru-ticker', re: new RegExp(`^/guru/([a-z0-9-]{1,120})/(?!(?:changes|mix|history|backtest)$)(${URL_SYMBOL_SRC})$`), params: (m) => ({ slug: m[1], ticker: m[2].toUpperCase() }), load: loadGuruTicker, cache: 'day' },
  { kind: 'filer', re: /^\/filer\/([a-z0-9-]{1,120})(?:\/(changes|mix|history|backtest))?$/, params: (m) => ({ slug: m[1], kind: 'filer', segment: m[2] || 'portfolio' }), load: loadManager, cache: 'day' },
  { kind: 'gurus', re: /^\/gurus$/, load: loadGurus, cache: 'day' },
  { kind: 'filers', re: /^\/filers(?:\/([a-z0-9]))?$/, params: (m) => ({ letter: m[1] || 'a' }), load: loadFilers, cache: 'day' },
  { kind: 'insider-signal', re: /^\/insiders\/(cluster|csuite|penny)$/, load: loadTeaserOnly, cache: 'hour' },
  { kind: 'reports', re: /^\/reports(?:\/(\d{4}-q[1-4]))?$/, params: (m) => ({ id: m[1] || null }), load: loadReports, cache: 'day' },
  { kind: 'calendar', re: /^\/calendar$/, load: loadCalendar, cache: () => (inFilingSeason() ? 'hour' : 'day') },
  { kind: 'accuracy', re: /^\/accuracy$/, load: loadAccuracy, cache: 'day' },
  { kind: 'filings', re: /^\/filings$/, load: loadFilings, cache: 'hour' },
  { kind: 'stock-screen', re: /^\/screen\/stocks$/, load: loadStockScreen, cache: 'hour' },
  { kind: 'emerging', re: /^\/emerging-managers$/, load: loadEmerging, cache: 'day' },
  { kind: 'congress', re: /^\/congress$/, load: loadCongress, cache: 'hour' },
  { kind: 'congress-committee', re: /^\/congress\/committee\/([a-z0-9-]{1,160})$/, params: (m) => ({ slug: m[1] }), load: loadCongressCommittee, cache: 'hour' },
  { kind: 'congress-member', re: /^\/congress\/([a-z0-9-]{1,120})$/, params: (m) => ({ slug: m[1] }), load: loadCongressMember, cache: 'hour' },
  { kind: 'rankings', re: /^\/rankings\/(most-bought|most-sold|consensus|conviction|options)$/, params: (m) => ({ kind: m[1] }), load: loadRankings, cache: 'hour' },
  { kind: 'stock', re: new RegExp(`^/stock/(${URL_SYMBOL_SRC})$`), params: (m, qs) => ({ ticker: m[1].toUpperCase(), cusip: qs.get('cusip') }), load: loadStock, cache: 'day' },
  { kind: 'consensus', re: /^\/consensus(?:\/(bought|sold|new|funds|universe))?$/, params: (m) => ({ segment: m[1] || 'held' }), load: loadConsensusPage, cache: 'hour' },
  { kind: 'insiders', re: /^\/insiders$/, params: (m, qs) => ({ tab: qs.get('tab') }), load: loadInsiders, cache: 'hour' },
  { kind: 'pricing', re: /^\/pricing$/, load: loadPricing, cache: 'none' },
  { kind: 'checkout', re: /^\/checkout\/(success|cancel)$/, load: async () => [], cache: 'none' },
  // where the confirmation and unsubscribe links in a mail land: the page reads its token client-side
  { kind: 'lead', re: /^\/(thanks|unsubscribe)$/, load: async () => [], cache: 'none' },
  { kind: 'report', re: /^\/report$/, params: (m, qs) => ({ quarter: qs.get('q') }), load: loadReport, cache: 'hour' },
  { kind: 'screen', re: /^\/screen$/, load: loadSummaryOnly, cache: 'hour' },
  { kind: 'compare', re: /^\/compare$/, load: loadCompare, cache: 'hour' },
  { kind: 'watchlist', re: /^\/watchlist$/, load: async () => [], cache: 'none' },
  { kind: 'account', re: /^\/account$/, load: async () => [], cache: 'none' },
  // the portfolio matcher's empty form is a public, indexable page; results load client-side
  { kind: 'match', re: /^\/match$/, load: loadGuruCoverage, cache: 'day' },
];

// static content: language-specific slugs; a slug from the other language
// 301s to the right one (handled in ssr.js via `redirect`)
function contentRoute(pathname, lang) {
  const hit = contentByPath(pathname);
  if (!hit) return null;
  return { route: { kind: 'content', load: async () => (hit.lang === lang ? [] : { redirect: hit.entry.paths[lang], status: 301 }), cache: 'day' }, params: {} };
}

export function matchRoute(pathname, search, lang = 'en') {
  const c = contentRoute(pathname, lang);
  if (c) return c;
  const qs = new URLSearchParams(search || '');
  for (const r of ROUTES) {
    const m = r.re.exec(pathname);
    if (m) return { route: r, params: r.params ? r.params(m, qs) : {} };
  }
  return null;
}
