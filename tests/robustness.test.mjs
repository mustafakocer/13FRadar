// Requests nobody means to send: they must cost nothing and answer plainly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import api from '../api/index.js';
import { answer } from '../api/_handlers/insider-feed.js';
import { compareBooks } from '../client/src/lib/compareMetrics.js';
import { inferSplits, splitRatio, universeRows } from '../api/_lib/inferredSplits.js';

const call = async (query, url = '/api') => {
  const res = { code: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await api({ query, url, headers: {}, method: 'GET' }, res);
  return res;
};

test('the router knows its own routes and nothing a plain object inherits', async () => {
  for (const p of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'nope']) assert.equal((await call({ __path: p })).code, 404, p);
  assert.equal((await call({ __path: '%E0%A4%A' })).code, 400);
  assert.equal((await call({}, '/api/%E0%A4%A')).code, 400);
});

test('an unknown insider tab is the default tab', async () => {
  const [a, b] = await Promise.all([answer({ tab: 'nope' }), answer({ tab: 'latest' })]);
  assert.deepEqual(a.rows, b.rows);
  assert.equal(a.total, b.total);
});

test('the page template is filled without replacement patterns: "$&" in a name stays a name', () => {
  const src = fs.readFileSync(new URL('../api/ssr.js', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const html = template()'), src.indexOf("res.setHeader('Content-Type'"));
  assert.equal((block.match(/\.replace\(/g) || []).length, (block.match(/\(\) =>/g) || []).length);
});

test('no function carries the logo folder, and no migration run defaults to all of them', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const [fn, f] of Object.entries(cfg.functions)) {
    assert.match(f.excludeFiles, /logos/, fn);
    assert.doesNotMatch(f.includeFiles, /dist\/\*\*/, fn);
  }
  const wf = fs.readFileSync(new URL('../.github/workflows/db-migrate.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /default: 'all'/);
  for (const n of fs.readdirSync(new URL('../.github/workflows/', import.meta.url))) assert.match(fs.readFileSync(new URL(`../.github/workflows/${n}`, import.meta.url), 'utf8'), /^ *permissions:/m, `${n}: the token's rights are not stated`);
});

test('a reverse split comes in any whole number, but only exactly on it', () => {
  assert.equal(splitRatio(1 / 35, 0.01), 1 / 35);
  assert.equal(splitRatio(1 / 36.5), null);
  assert.equal(splitRatio(35), null, 'nobody splits 35-for-1');
});

test('splits are also read off the filers outside the panel, for the newest quarter only', () => {
  const history = { gurus: { g: { quarters: [{ reportDate: '2026-09-30' }], positions: {} } } };
  const entry = (reportDate, x = {}) => ({ reportDate, top: [{ cusip: 'C', shares: 10, value: 3000, ...x }] });
  const latest = { 1: entry('2026-09-30'), 2: entry('2026-09-30'), 3: entry('2026-06-30'), 4: entry('2026-09-30', { putCall: 'Call' }), g: entry('2026-09-30') };
  const rows = universeRows(latest, history, () => 'EFG');
  assert.deepEqual(Object.keys(rows).sort(), ['u1', 'u2']);
  const { byTicker } = inferSplits({ gurus: { ...history.gurus, ...rows } }, { closeOf: () => 100 });
  assert.deepEqual([byTicker.EFG[0].ratio, byTicker.EFG[0].date, byTicker.EFG[0].evidence.holders], [3, '2026-10-01', 2]);
});

test('two books are compared by company, share lines only', () => {
  assert.equal(typeof compareBooks, 'function');
  const a = { aum: 200, positions: [{ cusip: 'NEW', ticker: 'XOM', value: 100, weight: 100, shares: 10 }, { cusip: 'P', ticker: 'SPY', putCall: 'Put', value: 100, weight: 100, shares: 1 }] };
  const b = { aum: 50, positions: [{ cusip: 'OLD', ticker: 'XOM', value: 50, weight: 100, shares: 5 }] };
  const r = compareBooks(a, b);
  assert.equal(r.common.length, 1);
  assert.equal(r.union, 1);
});

test('no workflow line is a plain scalar with ": " in it: GitHub refuses the whole file, and says so nowhere', () => {
  // weekly-sample.yml sat on main for weeks without a single run
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const n of fs.readdirSync(dir)) {
    let block = null; // the indent of the "key: |" whose text we are inside
    fs.readFileSync(new URL(n, dir), 'utf8').split('\n').forEach((line, i) => {
      const indent = line.search(/\S/);
      if (indent < 0) return;
      if (block != null && indent > block) return;
      block = null;
      const m = /^\s*(?:- )?[\w.-]+:\s+(.*)$/.exec(line);
      if (!m) return;
      const v = m[1].trim();
      if (/^[|>][+-]?\d?$/.test(v)) block = indent;
      else if (!/^['"{[#&*]/.test(v)) assert.doesNotMatch(v.replace(/\s#.*$/, ''), /:\s|:$/, `${n}:${i + 1}`);
    });
  }
});

test('a data file the functions read is named in a literal require or by vercel.json, or production does not have it', () => {
  const src = fs.readFileSync(new URL('../api/_handlers/manager.js', import.meta.url), 'utf8');
  for (const f of ['data-accuracy.json', 'universe.json', 'consensus.json']) assert.ok(src.includes(`require('../../client/public/${f}')`), f);
});
