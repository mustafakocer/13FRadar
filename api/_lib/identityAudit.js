// Is every line of the tracked books under the right symbol?
//
// A 13F names a security by CUSIP; the ticker is ours (security master). Two
// mistakes there pass every count, total and weight check, and still tell a
// reader something false:
//
//   renumbered  a company gets a new CUSIP (Exxon Mobil → ExxonMobil Holdings,
//               September 2026) and the old one sits under another symbol:
//               every holder "sold" one stock and "bought" another.
//   shared      two companies under one symbol (TD Ameritrade under American
//               Tower's AMT): one's shares count as the other's.
//
// Both are visible in the books themselves, so the nightly audit looks. The
// cure is a line in api/_lib/cusipCorrections.js.
//
// Pure: guru-history.json goes in.
const NOISE = new Set('INC CORP CO LTD PLC LLC LP SA NV AG SE CORPORATION COMPANY INCORPORATED LIMITED NEW DEL THE CL CLASS COM ORD SHS ADR HLDG HLDGS HOLDING HOLDINGS GROUP GRP INTL TRUST TR'.split(' '));
export function issuerKey(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !NOISE.has(w))
    .join('');
}
export const sameIssuer = (a, b) => {
  const [x, y] = [issuerKey(a), issuerKey(b)];
  return Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x));
};

// A holder that kept the position files the same count under the new number;
// one that traded a little is still within a third of it. Two funds agreeing
// is a corporate action, one is a fund swapping share classes.
export const MIN_FUNDS = 2;
const near = (a, b) => a > 0 && b > 0 && Math.abs(Math.log(a / b)) < Math.log(4 / 3);

// → [{ quarter, from: { cusip, ticker, issuer }, to: {…}, funds }]
export function renumbered(history, { minFunds = MIN_FUNDS } = {}) {
  const pairs = new Map();
  for (const g of Object.values(history?.gurus || {})) {
    const [prev, last] = (g.quarters || []).slice(-2).map((q) => q.reportDate);
    if (!last) continue;
    const gone = [];
    const come = [];
    for (const [cusip, e] of Object.entries(g.positions || {})) {
      const a = (e.series || []).find((r) => r[0] === prev);
      const b = (e.series || []).find((r) => r[0] === last);
      if (a && !b) gone.push({ cusip, e, shares: a[1] });
      if (b && !a) come.push({ cusip, e, shares: b[1] });
    }
    for (const x of gone)
      for (const y of come) {
        if ((x.e.ticker || x.cusip) === (y.e.ticker || y.cusip) || !near(x.shares, y.shares) || !sameIssuer(x.e.issuer, y.e.issuer)) continue;
        const k = `${last}|${x.cusip}|${y.cusip}`;
        const id = (z) => ({ cusip: z.cusip, ticker: z.e.ticker || null, issuer: z.e.issuer });
        if (!pairs.has(k)) pairs.set(k, { quarter: last, from: id(x), to: id(y), funds: 0 });
        pairs.get(k).funds++;
      }
  }
  return [...pairs.values()].filter((p) => p.funds >= minFunds).sort((a, b) => b.funds - a.funds);
}

// → [{ ticker, a: { cusip, issuer }, b: {…}, funds }]: two issuers with
// nothing in common in their names, held side by side under one symbol
export function sharedSymbol(history) {
  const out = new Map();
  const word = (n) => String(n || '').toUpperCase().replace(/[^A-Z ]/g, '').trim().split(/\s+/)[0];
  for (const g of Object.values(history?.gurus || {})) {
    const by = new Map();
    for (const [cusip, e] of Object.entries(g.positions || {})) if (e.ticker) by.set(e.ticker, [...(by.get(e.ticker) || []), [cusip, e]]);
    for (const [ticker, list] of by) {
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const [[ca, a], [cb, b]] = [list[i], list[j]];
          if (word(a.issuer) === word(b.issuer) || sameIssuer(a.issuer, b.issuer)) continue;
          const dates = new Set(a.series.map((r) => r[0]));
          if (!b.series.some((r) => dates.has(r[0]))) continue;
          const k = [ticker, ...[ca, cb].sort()].join('|');
          if (!out.has(k)) out.set(k, { ticker, a: { cusip: ca, issuer: a.issuer }, b: { cusip: cb, issuer: b.issuer }, funds: 0 });
          out.get(k).funds++;
        }
    }
  }
  return [...out.values()].sort((a, b) => b.funds - a.funds);
}

// The findings of the nightly audit (dataAudit.js). Warnings: the book is
// what the fund filed, the name on one line of it is not.
export function identityFindings(history) {
  const show = (z) => `${z.ticker || '—'} ${z.cusip}`;
  return [
    ...renumbered(history).slice(0, 10).map((p) => ({ severity: 'warn', rule: 'identity', message: `${p.funds} fund(s) left ${show(p.from)} (${p.from.issuer}) for ${show(p.to)} (${p.to.issuer}) in ${p.quarter} with the same shares — one company with a new CUSIP? (api/_lib/cusipCorrections.js)` })),
    ...sharedSymbol(history).slice(0, 10).map((p) => ({ severity: 'warn', rule: 'identity', message: `${p.ticker} stands for two companies in ${p.funds} fund(s): ${p.a.issuer} (${p.a.cusip}) and ${p.b.issuer} (${p.b.cusip}) — correct one in api/_lib/cusipCorrections.js` })),
  ];
}
