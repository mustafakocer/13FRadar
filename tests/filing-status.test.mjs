// A fund whose newest book is not the newest quarter must say so, and its old
// book must not speak for the new quarter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dueQuarter, filingStatus, listNotices, parseReportingManagers } from '../api/_lib/filingStatus.js';
import { isPreviousQuarter, panelQuarter, PANEL_SHARE } from '../api/_lib/consensusBuild.js';
import { STUB_MAX_DAYS } from '../api/_lib/performance.js';
import { GURUS, guruByCik, lineage } from '../api/_lib/gurus.js';

const at = (d) => new Date(`${d}T12:00:00Z`);
const f = (reportDate) => ({ reportDate, acc: reportDate });

test('overdue only after the deadline and a week of grace', () => {
  // Q3 2026 is due on Monday 16 November (the 14th is a Saturday)
  const filings = [f('2026-06-30')];
  assert.equal(filingStatus({ filings, now: at('2026-11-16') }), null);
  assert.equal(filingStatus({ filings, now: at('2026-11-23') }), null);
  const late = filingStatus({ filings, now: at('2026-11-24') });
  assert.deepEqual([late.kind, late.period, late.lastReport], ['overdue', '2026-09-30', '2026-06-30']);
  assert.equal(filingStatus({ filings: [f('2026-09-30')], now: at('2026-12-29') }), null);
  assert.equal(filingStatus({ filings: [], now: at('2026-12-29') }), null);
  assert.equal(dueQuarter(at('2026-12-29')).quarterEnd, '2026-09-30');
});

test('a notice for a newer quarter says so at once; one for the same quarter says nothing', () => {
  const sub = { filings: { recent: { form: ['13F-NT', '13F-HR', '4'], accessionNumber: ['n', 'h', 'x'], filingDate: ['2026-11-17', '2026-08-14', '2026-08-01'], reportDate: ['2026-09-30', '2026-06-30', ''] } } };
  const notices = listNotices(sub);
  assert.deepEqual(notices.map((n) => n.acc), ['n']);
  assert.equal(filingStatus({ filings: [f('2026-06-30')], notices, now: at('2026-11-18') }).kind, 'notice');
  assert.equal(filingStatus({ filings: [f('2026-09-30')], notices, now: at('2026-11-18') }), null);
  assert.deepEqual(listNotices(null), []);
});

test('the managers a notice names, with and without namespaces and CIKs', () => {
  const xml = `<ns1:otherManagersInfo><ns1:otherManager><ns1:cik>1001085</ns1:cik><ns1:form13FFileNumber>028-1</ns1:form13FFileNumber><ns1:name>Brookfield &amp; Co</ns1:name></ns1:otherManager><otherManager><name>Second</name></otherManager></ns1:otherManagersInfo>`;
  assert.deepEqual(parseReportingManagers(xml).map((m) => [m.name, m.cik]), [['Brookfield & Co', '0001001085'], ['Second', null]]);
  assert.deepEqual(parseReportingManagers('<edgarSubmission/>'), []);
});

test('the consensus quarter turns when most of the panel has filed it, and compares consecutive quarters only', () => {
  const q = (n, m) => [...Array(n).fill('2026-09-30'), ...Array(m).fill('2026-06-30')];
  assert.equal(panelQuarter(q(74, 26), PANEL_SHARE), '2026-06-30');
  assert.equal(panelQuarter(q(75, 25), PANEL_SHARE), '2026-09-30');
  assert.ok(isPreviousQuarter('2026-06-30', '2026-09-30'));
  assert.ok(!isPreviousQuarter('2026-03-31', '2026-09-30'), 'a gap in the filings');
  assert.ok(!isPreviousQuarter('2026-09-30', '2026-09-30'));
});

test('a book stands for today until its successor is due, not for two months after', () => {
  const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
  assert.ok(days('2026-06-30', '2026-11-16') <= STUB_MAX_DAYS, 'still current on the deadline');
  assert.ok(days('2026-06-30', '2026-12-29') > STUB_MAX_DAYS, 'Cantillon in December is not');
  assert.ok(days('2025-09-30', '2026-02-17') <= STUB_MAX_DAYS, 'the longest wait: Presidents\' Day');
});

test('a book that moved to another filer: each page names the other', () => {
  assert.equal(lineage('0001336528').to.cik, '0002026053');
  assert.equal(lineage('2026053').from.cik, '0001336528');
  assert.equal(lineage('0001067983'), null);
  for (const g of GURUS) {
    if (g.successor) assert.ok(guruByCik(g.successor), `${g.name}: the successor is in the registry`);
    if (g.leadership) for (const l of ['tr', 'en']) assert.ok(g.leadership[l]?.length > 40, `${g.name}: ${l}`);
  }
});
