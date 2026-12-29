let authToken = null;
export const setAuthToken = (t) => {
  authToken = t;
};

// A request that never answers used to leave the page on its spinner for as
// long as the browser cared to wait. Every call now carries a deadline; when
// it passes the fetch is aborted and the page gets an error it can show.
export const REQUEST_TIMEOUT_MS = 10000;

async function request(url, { method = 'GET', timeoutMs = REQUEST_TIMEOUT_MS, json = undefined } = {}) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}), ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (e) {
    const timedOut = e?.name === 'AbortError';
    const err = new Error(timedOut ? `timeout after ${Math.round(timeoutMs / 1000)}s` : e?.message || 'network error');
    err.timeout = timedOut;
    err.status = 0;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data.error || `HTTP ${r.status}`);
    err.status = r.status;
    if (data.code) err.code = data.code;
    throw err;
  }
  return data;
}

const get = (url, opts) => request(url, opts);
const post = (url, opts) => request(url, { ...opts, method: 'POST' });

export const api = {
  // meta: lib/metaPixel.js metaParams(), present only with marketing consent
  checkout: (cycle, meta = null) => post(`/api/checkout?${new URLSearchParams({ cycle: cycle === 'y' ? 'y' : 'm', ...(meta || {}) })}`),
  // lead magnets (api/_handlers/leads.js); the address travels in the body, never the URL
  subscribe: (payload) => post('/api/subscribe', { json: payload }),
  unsubscribe: (token) => post(`/api/unsubscribe?t=${encodeURIComponent(token)}`),
  portfolioMatch: (tickers, grant = null) => get(`/api/portfolio-match?${new URLSearchParams({ t: tickers.join(','), ...(grant ? { g: grant } : {}) })}`),
  metaEvent: (event, meta) => (meta ? post(`/api/meta-event?${new URLSearchParams({ event, ...meta })}`) : Promise.resolve(null)),
  plans: () => get('/api/plans'),
  portal: () => post('/api/portal'),
  search: (q) => get(`/api/search?q=${encodeURIComponent(q)}`),
  manager: (cik) => get(`/api/manager/${cik}`),
  // The free view answers from the stored snapshot; a Pro request for the
  // whole book reads the filing from EDGAR (submissions, index, the info
  // table XML — tens of MB for the largest filers) and resolves tickers, so
  // it earns the same 30s leash as the backtest (the function's own limit).
  holdings: (cik, acc, opts = {}) => {
    const qs = new URLSearchParams(opts).toString();
    const full = opts.full === '1';
    return get(`/api/holdings/${cik}/${acc}${qs ? `?${qs}` : ''}`, full ? { timeoutMs: 30000 } : undefined);
  },
  // what a filing bought and sold vs the one before (FAQ + Changes tab)
  changes: (cik, acc, opts = {}) => {
    const qs = new URLSearchParams(opts).toString();
    return get(`/api/changes/${cik}/${acc}${qs ? `?${qs}` : ''}`, opts.full === '1' ? { timeoutMs: 30000 } : undefined);
  },
  aumHistory: (cik) => get(`/api/aum-history/${cik}`),
  returns: (symbols) => get(`/api/returns?symbols=${symbols.join(',')}`),
  stock: (ticker) => get(`/api/stock/${encodeURIComponent(ticker)}`),
  chart: (ticker, range = '1y') =>
    get(`/api/chart/${encodeURIComponent(ticker)}?range=${range}`),
  perf: (ticker) => get(`/api/perf/${encodeURIComponent(ticker)}`),
  sectors: (symbols) => get(`/api/sectors?symbols=${symbols.join(',')}`),
  positionHistory: (cik, cusip, type = '') =>
    get(`/api/position-history/${cik}/${encodeURIComponent(cusip)}${type ? `?type=${type}` : ''}`),
  consensus: () => get('/api/consensus'),
  insiders: (ticker) => get(`/api/insiders/${encodeURIComponent(ticker)}`),
  // the backtest reads price series for up to 150 names; it earns a longer leash
  backtest: (cik, opts = {}) => {
    const qs = new URLSearchParams(opts).toString();
    return get(`/api/backtest/${cik}${qs ? `?${qs}` : ''}`, { timeoutMs: 30000 });
  },
  universe: async () => {
    const r = await fetch('/universe.json');
    if (!r.ok) throw new Error('no-universe');
    return r.json();
  },
  stocksUniverse: async () => {
    const r = await fetch('/stocks.json');
    if (!r.ok) throw new Error('no-stocks-universe');
    return r.json();
  },
  stockOwnership: (cusip) => get(`/api/stock-ownership?cusip=${encodeURIComponent(cusip)}`, { timeoutMs: 30000 }),
  managerStats: (cik) => get(`/api/manager-stats/${cik}`),
  calendar: () => get('/api/calendar'),
  dataAccuracy: async () => {
    const r = await fetch('/data-accuracy.json');
    if (!r.ok) throw new Error('no-data-accuracy');
    return r.json();
  },
  reports: () => get('/api/report'),
  related: (cik) => get(`/api/related/${cik}`),
  report: (id) => get(`/api/report-id/${encodeURIComponent(id)}`),
  emerging: () => get('/api/emerging'),
  congress: () => get('/api/congress'),
  congressFeed: (f = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v !== '' && v != null) qs.set(k, v);
    return get(`/api/congress-feed?${qs}`);
  },
  congressMember: (slug) => get(`/api/congress-member/${encodeURIComponent(slug)}`),
  congressCommittee: (slug) => get(`/api/congress-committee/${encodeURIComponent(slug)}`),
  congressTicker: (ticker) => get(`/api/congress-ticker/${encodeURIComponent(ticker)}`),
  // free: time held and cost of the ten largest holdings; full: Pro only
  guruHistory: (cik, { full = false } = {}) => get(`/api/guru-history/${cik}${full ? '?full=1' : ''}`),
  guruForm4: (cik) => get(`/api/guru-form4/${cik}`),
  guruPerformance: (cik) => get(`/api/guru-performance-of/${cik}`),
  guruPerformanceList: () => get('/api/guru-performance'),
  guruStock: ({ ticker, cusip }) =>
    get(`/api/guru-stocks?${cusip ? `cusip=${encodeURIComponent(cusip)}` : `ticker=${encodeURIComponent(ticker)}`}`),
  guruStocks: ({ limit, sector, cap, minHolders, strongBuy } = {}) => {
    const qs = new URLSearchParams();
    if (limit) qs.set('limit', limit);
    if (sector) qs.set('sector', sector);
    if (cap) qs.set('cap', cap);
    if (minHolders) qs.set('minHolders', minHolders);
    if (strongBuy) qs.set('strongBuy', '1');
    const q = qs.toString();
    return get(`/api/guru-stocks${q ? `?${q}` : ''}`);
  },
  guruOptions: () => get('/api/guru-stocks?view=options'),
  guruTicker: (cik, ticker, { full = false } = {}) => get(`/api/guru-history-ticker/${cik}/${encodeURIComponent(ticker)}${full ? '?full=1' : ''}`),
  slug: (slug) => get(`/api/slug-of/${encodeURIComponent(slug)}`),
  gurus: () => get('/api/slug?kind=guru'),
  filersByLetter: (letter) => get(`/api/slug?letter=${encodeURIComponent(letter)}`),
  insiderFeed: (params) => get(`/api/insider-feed?${new URLSearchParams(params).toString()}`),
};
