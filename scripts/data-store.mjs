// The data files in the private R2 bucket (api/_lib/dataStore.js,
// docs/VERI-DEPOSU.md).
//
//   node scripts/data-store.mjs pull                  bucket → working tree
//   node scripts/data-store.mjs sync <paths…>         take other jobs' newer files in
//   node scripts/data-store.mjs push [--defer|--no-deploy] <paths…>
//                                                     store what this run changed, then
//                                                     ask Vercel for a deployment
//   node scripts/data-store.mjs seed [--force]        working tree → first snapshot
//   node scripts/data-store.mjs verify                bucket against the working tree
//
// pull, sync and push do nothing unless DATA_SOURCE=r2: git is the source
// then. seed and verify only need the keys, to prepare the move.
// Env: DATA_SOURCE, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
//      R2_BUCKET (fundocap-data), R2_ENDPOINT (instead of the account id),
//      VERCEL_DEPLOY_HOOK (push).
// The logs are public: file names and counts only, never a key or a figure.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { storeConfig, bucketClient, pull, sync, push, seed, verify } from '../api/_lib/dataStore.js';
import { changedCode } from './stale-code-guard.mjs';

const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const paths = rest.filter((a) => !a.startsWith('--'));
const root = process.cwd();
const by = process.env.GITHUB_WORKFLOW || 'manual';

const fail = (msg) => {
  console.error(`::error::${msg}`);
  process.exit(1);
};

// Built by code that has changed on the branch since: not stored, and the
// workflow starts once more on the current code (stale-code-guard.mjs).
function staleCode() {
  const { GITHUB_SHA: from, GITHUB_REF_NAME: branch } = process.env;
  if (!from || !branch) return [];
  // no --depth: on the runner's shallow clone it would cut the branch off from
  // this run's commit, and a rebase after it would replay the whole tree
  execFileSync('git', ['fetch', '--quiet', 'origin', branch], { stdio: 'inherit' });
  return changedCode(from, 'FETCH_HEAD');
}

async function requestDeploy() {
  const hook = process.env.VERCEL_DEPLOY_HOOK;
  if (!hook) fail('VERCEL_DEPLOY_HOOK is not set: the data is stored, but the site was not asked to deploy it.');
  let why = '';
  for (let n = 0; n < 4; n++) {
    if (n) await new Promise((r) => setTimeout(r, 3000 * n));
    try {
      const r = await fetch(hook, { method: 'POST', signal: AbortSignal.timeout(20000) });
      if (r.ok) return console.log('data store: deployment requested');
      why = `HTTP ${r.status}`;
    } catch (e) {
      why = String(e.cause?.code || e.name); // never the address: it is the key
    }
  }
  return fail(`Vercel did not take the deployment request (${why}). The data is stored; the next deployment carries it.`);
}

try {
  const cfg = storeConfig();
  if (!['pull', 'sync', 'push', 'seed', 'verify'].includes(command)) fail(`unknown command "${command || ''}"`);
  if (!cfg.r2 && ['pull', 'sync', 'push'].includes(command)) {
    console.log(`data store: DATA_SOURCE is not r2 — git is the source, nothing to ${command}`);
    process.exit(0);
  }
  if (cfg.missing.length) fail(`data store: not configured: ${cfg.missing.join(', ')}`);
  const client = bucketClient(cfg);
  if (command === 'pull') await pull({ root, client });
  if (command === 'sync') await sync({ root, client, paths });
  if (command === 'seed') await seed({ root, client, by, force: flags.has('--force') });
  if (command === 'verify') {
    const v = await verify({ root, client });
    console.log(`data store: ${v.pointer.version}, ${v.files} files; ${v.missing.length} missing, ${v.extra.length} extra, ${v.different.length} different`);
    for (const f of [...v.missing, ...v.extra, ...v.different].slice(0, 20)) console.log(`  ${f}`);
    if (!v.ok) process.exit(1);
  }
  if (command === 'push') {
    // the bucket is what the site reads: a run on another branch reports only
    const branch = process.env.GITHUB_REF_NAME;
    if (branch && branch !== 'main') {
      console.log(`::warning::data store: this run is on ${branch}, not main — nothing stored`);
      process.exit(0);
    }
    const stale = staleCode();
    if (stale.length) {
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'stale=true\n');
      for (const f of stale.slice(0, 40)) console.log(`  ${f}`);
      fail('The code changed on the branch during this run: the data was built with the old code and is not stored. The next run rebuilds it.');
    }
    const r = await push({ root, client, paths, by, deploy: flags.has('--no-deploy') ? 'no' : flags.has('--defer') ? 'defer' : 'now' });
    if (r.deploy) await requestDeploy();
    else if (r.changed) console.log('data store: no deployment asked for; the next one carries this');
  }
} catch (e) {
  fail(e.message);
}
