// /api/guru-history/:cik names every open position of a fund. Free readers get
// the ten the portfolio table shows them; the rest needs a Pro token. Real
// history file, Supabase is a local stand-in; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { root, ssr } from './helpers.mjs';

process.env.GURU_HISTORY_FILE = path.join(root, 'api', '_data', 'guru-history.json');
const supabase = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const token = String(req.headers.authorization || '').replace('Bearer ', '');
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.url.startsWith('/auth/v1/user')) return ['pro-token', 'free-token'].includes(token) ? json(200, { id: token, email: 'x@example.com' }) : json(401, {});
    if (req.url.startsWith('/rest/v1/rpc/is_pro')) return json(200, token === 'pro-token');
    json(404, {});
  });
});
await new Promise((r) => supabase.listen(0, '127.0.0.1', r));
process.env.SUPABASE_URL = `http://127.0.0.1:${supabase.address().port}`;
process.env.SUPABASE_ANON_KEY = 'anon-key';
test.after(() => {
  supabase.closeAllConnections?.();
  supabase.close();
});

const { invoke } = await import('../api/_lib/ssr/invoke.js');
const { historyTable } = await import('../api/_lib/history.js');
const { latestHoldings } = await import('../api/_lib/latestHoldings.js');
const { default: handler } = await import('../api/_handlers/guru-history.js');
const BRK = '0001067983';
const names = (b) => [...new Set([...Object.keys(b.timeHeld), ...Object.keys(b.cost)])];

test('free: at most ten positions for every fund, however it is asked', async () => {
  for (const [cik, g] of Object.entries(historyTable().gurus)) {
    const open = Object.values(g.positions).filter((e) => e.heldQuarters > 0).length;
    const r = await invoke(handler, { cik });
    assert.equal(names(r.body).length, Math.min(10, open), g.name);
    assert.equal(r.body.locked, open > 10, g.name);
    assert.equal(r.body.quarters.length, g.quarters.length, 'the quarters stay public');
  }
  for (const headers of [{}, { authorization: 'Bearer free-token' }, { authorization: 'Bearer nonsense' }]) {
    const r = await invoke(handler, { cik: BRK, full: '1' }, headers);
    assert.equal(names(r.body).length, 10);
    assert.match(r.headers['cache-control'], /no-store/);
  }
  const anon = await invoke(handler, { cik: BRK }, { authorization: 'Bearer pro-token' });
  assert.equal(names(anon.body).length, 10, 'the CDN-cached address never carries the Pro answer');
  assert.match(anon.headers['cache-control'], /s-maxage/);
});

test('free: every share row the free portfolio table shows has its time held', async () => {
  let rows = 0;
  for (const [cik, g] of Object.entries(historyTable().gurus)) {
    const snap = latestHoldings(cik, g.quarters.at(-1).acc);
    if (!snap) continue;
    const { body } = await invoke(handler, { cik });
    for (const p of snap.positions.slice(0, 10)) {
      if (p.putCall || p.prn || !g.positions[p.cusip]) continue;
      rows++;
      assert.ok(body.timeHeld[p.cusip], `${g.name}: ${p.issuer}`);
    }
  }
  assert.ok(rows > 500, `${rows} rows compared`);
});

test('Pro: every open position, private', async () => {
  const r = await invoke(handler, { cik: BRK, full: '1' }, { authorization: 'Bearer pro-token' });
  const open = Object.values(historyTable().gurus[BRK].positions).filter((e) => e.heldQuarters > 0).length;
  assert.ok(open > 10);
  assert.equal(Object.keys(r.body.timeHeld).length, open);
  assert.equal(r.body.locked, false);
  assert.match(r.headers['cache-control'], /no-store/);
});

test('guru × ticker, free: figures for the ten largest, the activity alone for every other position', async () => {
  const FIGURES = ['shares', 'deltaShares', 'deltaPct', 'value', 'weight'];
  let locked = 0;
  for (const [cik, g] of Object.entries(historyTable().gurus)) {
    const free = new Set(names((await invoke(handler, { cik })).body));
    const held = Object.entries(g.positions).filter(([, e]) => e.heldQuarters > 0 && e.ticker).sort((a, b) => b[1].series.at(-1)[2] - a[1].series.at(-1)[2]);
    for (const [, e] of [held[0], held.at(-1)].filter(Boolean)) {
      for (const query of [{}, { full: '1' }]) {
        const { body } = await invoke(handler, { cik, ticker: e.ticker, ...query });
        assert.equal(body.locked, !free.has(body.cusip), `${g.name} ${e.ticker}`);
        if (!body.locked) continue;
        locked++;
        assert.equal(body.cost, null);
        for (const r of body.rows) assert.ok(FIGURES.every((k) => !(k in r)) && r.activity, `${g.name} ${e.ticker}`);
      }
    }
  }
  assert.ok(locked > 100, `${locked} locked answers`);
});

test('guru × ticker, Pro: the same position with every figure, private', async () => {
  const g = historyTable().gurus[BRK];
  const [cusip, e] = Object.entries(g.positions).filter(([, x]) => x.heldQuarters > 0 && x.ticker).sort((a, b) => a[1].series.at(-1)[2] - b[1].series.at(-1)[2])[0];
  const r = await invoke(handler, { cik: BRK, ticker: e.ticker, full: '1' }, { authorization: 'Bearer pro-token' });
  assert.equal(r.body.cusip, cusip);
  assert.equal(r.body.locked, false);
  assert.equal(r.body.rows.at(-1).shares, e.series.at(-1)[1]);
  assert.ok(r.body.cost);
  assert.match(r.headers['cache-control'], /no-store/);
  const free = await invoke(handler, { cik: BRK, ticker: e.ticker }, { authorization: 'Bearer pro-token' });
  assert.equal(free.body.locked, true, 'the CDN-cached address never carries the Pro answer');
});

test('SSR guru × ticker: a locked page is indexable, says what is behind Pro and leaks no figure', async () => {
  const g = historyTable().gurus[BRK];
  const [, e] = Object.entries(g.positions).filter(([, x]) => x.heldQuarters > 0 && x.ticker).sort((a, b) => a[1].series.at(-1)[2] - b[1].series.at(-1)[2])[0];
  const [, shares, value] = e.series.at(-1);
  for (const lang of ['tr', 'en']) {
    const { status, html } = await ssr(`/${lang}/guru/berkshire-hathaway-warren-buffett/${e.ticker}`);
    assert.equal(status, 200);
    assert.match(html, /data-pro-gate/);
    assert.doesNotMatch(html, /name="robots" content="[^"]*noindex/);
    assert.doesNotMatch(html, /undefined|NaN/);
    for (const x of [shares, value]) for (const s of [String(x), x.toLocaleString('en-US'), x.toLocaleString('tr-TR')]) assert.ok(!html.includes(s), `${lang}: ${s}`);
  }
  const top = await ssr('/tr/guru/berkshire-hathaway-warren-buffett/AAPL');
  assert.doesNotMatch(top.html, /data-pro-gate/);
  const aapl = Object.values(g.positions).find((x) => x.ticker === 'AAPL');
  assert.ok(top.html.includes(aapl.series.at(-1)[1].toLocaleString('tr-TR')));
});

test('SSR: the seeded history is the free one, under the key the page reads', async () => {
  const { status, html } = await ssr('/tr/guru/berkshire-hathaway-warren-buffett');
  assert.equal(status, 200);
  const at = html.indexOf('["guru-history","0001067983",false]');
  assert.ok(at > 0, 'seeded under [guru-history, cik, isPro]');
});
