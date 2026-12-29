// The proof behind the site's numbers: client/public/data-accuracy.json
// (api/_lib/accuracy.js says what is in it; /accuracy and the fund pages show
// it).
//
//   node scripts/build-accuracy.mjs            the funds that are due
//   node scripts/build-accuracy.mjs --all      every tracked fund
//   ACCURACY_LIMIT=20                          at most so many funds this run
//
// Runs inside consensus.yml, before its commit: no commit, no Vercel build of
// its own. A fund is read again when its filing changed or a month went by,
// so an ordinary night reads a handful of documents and the documents come
// from the EDGAR cache the same job already filled.
//
// A fund whose book does not match is written down as such, listed in the log
// as ::error:: and exits 1 — after the file is written, so the page tells the
// truth even on the night something is wrong. An unreadable filing (EDGAR
// throttling) keeps yesterday's row for the same filing.
import fs from 'node:fs';
import path from 'node:path';
import { checkFund } from './reconcile-edgar.mjs';
import { guruRow, guruSummary, isDue, signature, universeAccuracy } from '../api/_lib/accuracy.js';
import { completeQuarter } from '../api/_lib/universeSummary.js';
import { activeGurus } from '../api/_lib/gurus.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  } catch {
    return fallback;
  }
};
const OUT = path.join(root, 'client', 'public', 'data-accuracy.json');
const today = new Date().toISOString().slice(0, 10);
const limit = Number(process.env.ACCURACY_LIMIT || Infinity);
const all = process.argv.includes('--all');

const U = read('client/public/universe.json', null);
const latest = read('api/_data/latest-holdings.json', null)?.byCik;
if (!U?.rows?.length || !latest) {
  console.error('universe.json or latest-holdings.json is missing: nothing to compare');
  process.exit(1);
}
const quarter = completeQuarter(U.updatedAt || new Date().toISOString());
const before = read('client/public/data-accuracy.json', null)?.gurus?.byCik || {};

const byCik = {};
let reads = 0;
const failed = [];
for (const g of activeGurus(quarter)) {
  const entry = latest[g.cik];
  if (!entry) {
    byCik[g.cik] = { name: g.name, error: 'no stored book' };
    continue;
  }
  const old = before[g.cik];
  if ((!all && !isDue(entry, old, today)) || reads >= limit) {
    byCik[g.cik] = old && old.sig === signature(entry) ? old : { name: g.name, acc: entry.acc, error: 'not checked yet' };
    continue;
  }
  reads++;
  try {
    const r = await checkFund(g.cik, entry);
    byCik[g.cik] = { name: g.name, ...guruRow(entry, r, today) };
    if (!r.ok) failed.push(`${g.name} (${g.cik}) ${entry.acc}: ${r.notes.join('; ')}`);
  } catch (e) {
    console.log(`could not read ${g.name} (${g.cik}) ${entry.acc}: ${e.message}`);
    byCik[g.cik] = old && old.sig === signature(entry) && !old.error ? old : { name: g.name, acc: entry.acc, error: 'unreadable' };
  }
}

const out = {
  updatedAt: new Date().toISOString(),
  quarter,
  universe: universeAccuracy(U.rows, {
    quarter,
    flags: read('client/public/fund-flags.json', {}).byCik || {},
    reviewed: [...(read('config/reviewed-deviations.json', {}).deviations || []), ...(read('api/_data/auto-reviews.json', {}).reviews || [])],
  }),
  gurus: { ...guruSummary(byCik), byCik },
};
fs.writeFileSync(OUT, JSON.stringify(out));
const s = out.gurus;
console.log(`data-accuracy.json ${quarter}: ${s.ok}/${s.checked} tracked funds match SEC line by line (${s.lines} lines, ${s.bad} off, ${s.unread} unread; ${reads} read this run); universe ${out.universe.within1}/${out.universe.compared} totals within 1%, ${out.universe.exact} exact, open ${out.universe.byKind.review || 0}`);
if (failed.length) {
  for (const f of failed) console.error(`::error::${f}`);
  process.exit(1);
}
