// The definitions the fund pages stand on: what a weight is a share of, which
// company a CUSIP is, and what the page may claim about its own numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setWeights, weightBase, weightOf } from '../api/_lib/bookWeights.js';
import { CUSIP_CORRECTIONS } from '../api/_lib/cusipCorrections.js';
import { renamePositions, restateQuarters, mergeSameTicker, restateHeld, restateWeights } from '../api/_lib/reticker.js';
import { planRebuild, fingerprint } from '../api/_lib/historyPlan.js';
import { bookFigures, topShareValue } from '../api/_handlers/holdings.js';
import { freeRows } from '../api/_lib/freeHoldings.js';
import { issuerKey, sameIssuer, renumbered, sharedSymbol } from '../api/_lib/identityAudit.js';
import { isDue, proofFor, signature, universeAccuracy, RECHECK_DAYS } from '../api/_lib/accuracy.js';
import { tickerFor } from '../api/_lib/securityMaster.js';
import { DATASETS } from '../api/_lib/dataAudit.js';

const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m || ''} ${a} against ${b}`);

test('a weight is a share of the shares; an option line is measured on the same base and may pass 100%', () => {
  const book = [{ value: 60 }, { value: 40 }, { value: 250, putCall: 'Put' }];
  setWeights(book);
  assert.deepEqual(book.map((p) => p.weight), [60, 40, 250]);
  assert.equal(weightBase(350, 250), 100);
  assert.equal(weightBase(250, 250), 250, 'a book of options alone is measured on itself');
  assert.equal(weightBase(100, null), 100);
  assert.equal(weightOf(5, 0), 0);
});

test('the correction table: CUSIPs are nine characters, symbols are US symbols or none', () => {
  for (const [c, t] of Object.entries(CUSIP_CORRECTIONS)) {
    assert.match(c, /^[0-9A-Z]{9}$/);
    assert.ok(t === null || /^[A-Z]{1,5}(-[A-Z])?$/.test(t), `${c} → ${t}`);
    assert.equal(tickerFor(c), t, `${c}: the master answers with the correction`);
  }
});

// Exxon Mobil's CUSIP change as the site had stored it: the old number under a
// Frankfurt symbol, the whole holding "sold" and "bought" in one quarter
const exxon = () => ({
  name: 'Holder',
  quarters: [
    { reportDate: '2026-06-30', aum: 1000, count: 2, putCallValue: 0, turnover: 0, newCount: 0, exitCount: 0, top10: ['EXMOC', 'KO'] },
    { reportDate: '2026-09-30', aum: 1000, count: 2, putCallValue: 0, turnover: 40, newCount: 1, exitCount: 1, addCount: 0, reduceCount: 0, turnoverBase: 'shares', top10: ['XOM', 'KO'] },
  ],
  positions: {
    OLD: { ticker: 'EXMOC', issuer: 'EXXON MOBIL CORP', series: [['2026-06-30', 4, 400, 40]], heldQuarters: 0, firstSeen: '2016-12-31' },
    NEW: { ticker: 'XOM', issuer: 'EXXONMOBIL HOLDINGS CORP', series: [['2026-09-30', 4, 400, 40]], heldQuarters: 1, firstSeen: '2026-09-30' },
    KO: { ticker: 'KO', issuer: 'COCA COLA CO', series: [['2026-06-30', 6, 600, 60], ['2026-09-30', 6, 600, 60]], heldQuarters: 2 },
  },
});
const correctionOf = (c) => ({ OLD: 'XOM', NONE: null })[c];

test('a corrected symbol takes the invented sale and purchase back out of the stored history', () => {
  const g = exxon();
  const was = renamePositions(g, { correctionOf });
  assert.deepEqual([...was], [['OLD', 'EXMOC']]);
  assert.equal(restateQuarters(g, was), 1);
  const q = g.quarters[1];
  assert.deepEqual([q.turnover, q.newCount, q.exitCount], [0, 0, 0]);
  assert.deepEqual(g.quarters[0].top10, ['XOM', 'KO']);
  assert.equal(mergeSameTicker(g), 1);
  restateHeld(g);
  assert.deepEqual(Object.keys(g.positions).sort(), ['KO', 'NEW']);
  const x = g.positions.NEW;
  assert.deepEqual(x.series.map((r) => r[0]), ['2026-06-30', '2026-09-30']);
  assert.deepEqual(x.formerCusips, ['OLD']);
  assert.equal(x.heldQuarters, 2);
  // a second night changes nothing
  assert.equal(renamePositions(g, { correctionOf }).size, 0);
});

test('a symbol corrected to none leaves the other company alone, and is never merged with it', () => {
  const g = {
    quarters: [{ reportDate: '2020-06-30', aum: 100, turnover: null, top10: ['AMT', 'AMT'] }, { reportDate: '2020-09-30', aum: 100, turnover: 5, top10: ['AMT'] }],
    positions: {
      TOWER: { ticker: 'AMT', issuer: 'AMERICAN TOWER CORP', series: [['2020-06-30', 1, 50, 50], ['2020-09-30', 1, 50, 50]] },
      NONE: { ticker: 'AMT', issuer: 'TD AMERITRADE HLDG CORP', series: [['2020-06-30', 9, 50, 50]] },
    },
  };
  const wrong = structuredClone(g);
  assert.equal(mergeSameTicker(wrong), 0, 'two companies side by side are not a change of number');
  renamePositions(g, { correctionOf });
  assert.equal(g.positions.NONE.ticker, null);
  assert.equal(g.positions.TOWER.ticker, 'AMT');
  assert.deepEqual(g.quarters[1].top10, ['AMT'], 'American Tower keeps its place');
});

test('stored weights move to the shares base where the options are known, and stay where they are not', () => {
  const g = { quarters: [{ reportDate: 'a', aum: 100 }, { reportDate: 'b', aum: 100, putCallValue: 50 }], positions: { X: { series: [['a', 1, 25, 25], ['b', 1, 25, 25]] } } };
  restateWeights(g);
  assert.deepEqual(g.positions.X.series.map((r) => r[3]), [25, 50]);
});

test('the plan reads a quarter again for a figure the pages need, once', () => {
  const f = (reportDate, acc) => ({ reportDate, acc, filingDate: reportDate, amendments: [] });
  const filings = [f('2026-03-31', 'A'), f('2026-06-30', 'B'), f('2026-09-30', 'C')];
  const row = (d, acc, x) => ({ reportDate: d, acc, turnover: 5, putCallValue: 0, putValue: 0, addCount: 1, ...x });
  const plan = (rows) => planRebuild({ fp: fingerprint(filings), quarters: rows }, filings);
  assert.equal(plan([row('2026-03-31', 'A'), row('2026-06-30', 'B'), row('2026-09-30', 'C')]).mode, 'reuse');
  // no counts to give (a first filing) is an answer, not a gap
  assert.equal(plan([row('2026-03-31', 'A'), row('2026-06-30', 'B'), row('2026-09-30', 'C', { addCount: null })]).mode, 'reuse');
  // options in the book, turnover still on the old base
  const p = plan([row('2026-03-31', 'A'), row('2026-06-30', 'B', { putCallValue: 10 }), row('2026-09-30', 'C')]);
  assert.equal(p.mode, 'incremental');
  assert.ok(p.recompute.has('2026-06-30'));
  assert.ok(p.fetch.some((x) => x.acc === 'A'), 'measured against its predecessor');
  assert.equal(plan([row('2026-03-31', 'A'), row('2026-06-30', 'B', { putCallValue: 10, turnoverBase: 'shares' }), row('2026-09-30', 'C')]).mode, 'reuse');
});

test('the book figures are the whole filing or absent, never a sum over the rows at hand', () => {
  const rows = [{ value: 50 }, { value: 50 }, { value: 30, putCall: 'Put' }, { value: 10, putCall: 'Call' }];
  const full = bookFigures({ aum: 140, positions: rows, complete: true });
  assert.deepEqual(full, { optionValue: 40, options: { put: 30, call: 10 }, optionLines: 2, shareCount: 2, top10: 100 });
  const cut = bookFigures({ aum: 140, positions: rows.slice(0, 3), complete: false, putCallValue: 40 });
  assert.equal(cut.optionValue, 40);
  assert.equal(cut.options, undefined);
  assert.equal(cut.top10, undefined, 'nine rows of ten do not make a top ten');
  near(bookFigures({ aum: 140, positions: rows.slice(0, 3), complete: false, putCallValue: 40, topValue: 80 }).top10, 80, 'the stored history knows it');
  const ten = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i, { series: [['q', 1, i + 1]] }]));
  assert.equal(topShareValue({ positions: ten }, 'q'), 65);
  assert.equal(topShareValue({ positions: ten }, 'other'), null);
  const known = bookFigures({ aum: 140, positions: rows.slice(0, 3), complete: false, putCallValue: 40, quarter: { count: 2, optionLines: 2, putValue: 30 } });
  near(known.options.put, 30);
  near(known.options.call, 10);
  assert.deepEqual(bookFigures({ aum: 100, positions: rows.slice(0, 2), complete: false, putCallValue: 0 }).options, { put: 0, call: 0 });
});

test('the previous quarter of a renumbered security is found by its symbol, and only among the free rows', () => {
  const prev = [{ cusip: 'OLD000001' }, { cusip: 'KO0000001' }, ...Array.from({ length: 10 }, (_, i) => ({ cusip: `Z0000000${i}` }))];
  const id = (c) => ({ OLD000001: 'XOM', NEW000001: 'XOM' })[c] || c;
  assert.deepEqual(freeRows(prev, ['NEW000001'], ['NEW000001'], id), [prev[0]]);
  assert.deepEqual(freeRows(prev, ['Z00000009'], ['NEW000001'], id), [], 'a row nobody showed stays closed');
});

test('identity audit: a renumbered company and a shared symbol are named; look-alikes are not', () => {
  assert.equal(issuerKey('EXXON MOBIL CORP'), 'EXXONMOBIL');
  assert.ok(sameIssuer('EXXON MOBIL CORP', 'EXXONMOBIL HOLDINGS CORP'));
  assert.ok(!sameIssuer('AMERICAN TOWER CORP', 'TD AMERITRADE HLDG CORP'));
  const h = { gurus: { a: exxon(), b: exxon() } };
  const [r] = renumbered(h);
  assert.deepEqual([r.from.cusip, r.to.cusip, r.funds], ['OLD', 'NEW', 2]);
  assert.deepEqual(renumbered({ gurus: { a: exxon() } }), [], 'one fund can swap share classes');
  const sold = exxon();
  sold.positions.NEW.series[0][1] = 40; // ten times the shares: another trade
  assert.deepEqual(renumbered({ gurus: { a: sold, b: sold } }), []);
  const two = { gurus: { a: { quarters: [], positions: { T: { ticker: 'AMT', issuer: 'AMERICAN TOWER CORP', series: [['d', 1, 1]] }, U: { ticker: 'AMT', issuer: 'TD AMERITRADE HLDG CORP', series: [['d', 1, 1]] } } } } };
  assert.equal(sharedSymbol(two)[0].ticker, 'AMT');
  const spec = DATASETS.find((d) => d.key === 'guru-history');
  assert.deepEqual(spec.checks(h).map((f) => f.rule), ['identity']);
});

test('the page claims a check only for the very filing that was checked', () => {
  const e = { acc: 'A', count: 10, aum: 1000, reportDate: '2026-09-30' };
  const stored = { sig: signature(e), acc: 'A', ok: true, lines: 10, total: 1000, cover: true, checkedAt: '2026-12-01' };
  const accuracy = { updatedAt: '2026-12-02T00:00:00Z', gurus: { byCik: { '0000000001': stored } } };
  assert.equal(proofFor({ cik: '1', acc: 'A', accuracy }).kind, 'lines');
  assert.equal(proofFor({ cik: '1', acc: 'B', accuracy }), null, 'another filing');
  assert.equal(proofFor({ cik: '1', acc: 'A', accuracy: { gurus: { byCik: { '0000000001': { ...stored, ok: false } } } } }), null, 'one that did not match');
  const row = { cik: '0000000002', acc: 'C', aum: 1000, declared: 1000, positions: 5, reportDate: '2026-09-30' };
  assert.equal(proofFor({ cik: '2', acc: 'C', accuracy, row }).kind, 'total');
  assert.equal(proofFor({ cik: '2', acc: 'C', accuracy, row: { ...row, declared: 2000 } }), null);
  assert.equal(proofFor({ cik: '2', acc: 'C', accuracy, row: { ...row, misfiled: true } }), null);
  // due again: a new amendment, a failed check, or a month
  assert.equal(isDue(e, stored, '2026-12-05'), false);
  assert.equal(isDue({ ...e, amendments: [{ acc: 'A1' }] }, stored, '2026-12-05'), true);
  assert.equal(isDue(e, { ...stored, ok: false }, '2026-12-05'), true);
  assert.equal(isDue(e, stored, new Date(Date.parse('2026-12-01') + RECHECK_DAYS * 86400000).toISOString().slice(0, 10)), true);
});

test('universe accuracy: every filer is in exactly one place, and an open gap is listed first', () => {
  const row = (cik, x = {}) => ({ cik: String(cik).padStart(10, '0'), name: `F${cik}`, acc: `A${cik}`, reportDate: '2026-09-30', aum: 1000, declared: 1000, ...x });
  const u = universeAccuracy([row(1), row(2, { declared: 2000 }), row(3, { declared: 5000 }), row(4, { declared: 0 }), row(5, { reportDate: '2026-06-30' }), row(6, { misfiled: true })], { quarter: '2026-09-30', flags: { '0000000002': { acc: 'A2', kind: 'filer-error' } } });
  assert.equal(u.compared + u.noTotal, u.current);
  assert.equal(u.within1 + u.off, u.compared);
  assert.deepEqual([u.filers, u.older, u.misfiled, u.noTotal, u.off], [6, 1, 1, 1, 2]);
  assert.deepEqual(u.list.map((d) => d.kind), ['review', 'filer-error']);
});
