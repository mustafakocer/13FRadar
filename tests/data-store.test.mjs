// The data files in the private bucket (api/_lib/dataStore.js): signing, the
// archive, two jobs finishing together, and the wiring of the workflows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  sign, pack, unpack, isDataFile, listFiles, storeConfig, bucketClient, pull, sync, push, seed, verify, expired, mergeAudit, readBase, AUDIT_FILE, POINTER,
} from '../api/_lib/dataStore.js';
import { decide, deployRequested } from '../scripts/vercel-ignore.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const quiet = () => {};
const KEY = { accessKeyId: 'AKID', secretAccessKey: 'SECRET' };

// An in-memory bucket that checks every signature and honours If-Match.
async function fakeR2(t) {
  const objects = new Map();
  const log = [];
  const hooks = { before: null, fail: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const url = `http://${req.headers.host}${req.url}`;
      const u = new URL(url);
      const key = decodeURIComponent(u.pathname.replace(/^\/fundocap-data\/?/, ''));
      log.push(`${req.method} ${key || '(list)'}`);
      const send = (status, data = '', headers = {}) => {
        res.writeHead(status, headers);
        res.end(data);
      };
      const names = /SignedHeaders=([^,]+)/.exec(req.headers.authorization || '')?.[1].split(';') || [];
      const headers = Object.fromEntries(names.filter((n) => n !== 'host' && !n.startsWith('x-amz-')).map((n) => [n, req.headers[n]]));
      const d = req.headers['x-amz-date'] || '';
      const now = new Date(d.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'));
      const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
      if (sign({ method: req.method, url, headers, payloadHash, ...KEY, now }).authorization !== req.headers.authorization) return send(403, '<Code>SignatureDoesNotMatch</Code>');
      if (hooks.before) await hooks.before(req.method, key);
      const status = hooks.fail.length && hooks.fail[0].key === key && hooks.fail[0].method === req.method ? hooks.fail.shift() : null;
      if (status && !status.after) return send(status.status);
      const have = objects.get(key);
      if (req.method === 'GET' && !key) {
        return send(200, `<R><IsTruncated>false</IsTruncated>${[...objects.keys()].filter((k) => k.startsWith('snapshots/')).map((k) => `<Key>${k}</Key>`).join('')}</R>`);
      }
      if (req.method === 'GET') return have ? send(200, have.body, { etag: have.etag }) : send(404, '<Code>NoSuchKey</Code>');
      if (req.method === 'DELETE') return objects.delete(key), send(204);
      if (req.headers['if-match'] && req.headers['if-match'] !== have?.etag) return send(412);
      if (req.headers['if-none-match'] === '*' && have) return send(412);
      const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
      objects.set(key, { body, etag });
      return status ? send(status.status) : send(200, '', { etag });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const env = { DATA_SOURCE: 'r2', R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`, R2_ACCESS_KEY_ID: KEY.accessKeyId, R2_SECRET_ACCESS_KEY: KEY.secretAccessKey };
  return { objects, log, hooks, env, client: bucketClient(storeConfig(env), { waitMs: 1 }) };
}
const tree = (t, files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  put(dir, files);
  return dir;
};
const put = (dir, files) => {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
};
const get = (dir, rel) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const START = {
  'api/_data/guru-history.json': 'H1',
  'api/_data/insiders.json': 'I1',
  'api/_data/ticker-meta.json': 'T1',
  'api/_data/prices/AAPL.json': 'A1',
  'api/_data/prices/MSFT.json': 'M1',
  'api/_data/prices/GONE.json': 'G1',
  'client/public/consensus.json': 'C1',
};
async function started(t, n = 2) {
  const r2 = await fakeR2(t);
  await seed({ root: tree(t, START), client: r2.client, by: 'seed', log: quiet });
  const dirs = [];
  for (let i = 0; i < n; i++) {
    dirs.push(tree(t));
    await pull({ root: dirs[i], client: r2.client, log: quiet });
  }
  return { ...r2, dirs };
}
const job = (client, dir, paths, extra = {}) => push({ root: dir, client, paths, by: 'job', log: quiet, waitMs: 1, ...extra });

test('sign: the worked example of the AWS Signature Version 4 documentation', () => {
  const h = sign({
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    headers: { Range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test('the archive returns every byte, and refuses damage and any path that is not data', () => {
  const files = new Map([['api/_data/a.json', Buffer.from('{"ş":1}\n')], ['client/public/b.json', Buffer.alloc(0)], ['reports/c.md', crypto.randomBytes(5000)]]);
  const back = unpack(pack(files));
  assert.deepEqual([...back.keys()], [...files.keys()].sort());
  for (const [k, v] of files) assert.ok(back.get(k).equals(v), k);
  for (const bad of ['scripts/x.mjs', 'api/_lib/x.js', 'api/_data/../_lib/x.js', '/etc/passwd', 'client/public/logos/A.png']) assert.throws(() => unpack(pack(new Map([[bad, Buffer.from('x')]]))), /unexpected path/, bad);
  const gz = pack(files);
  gz[gz.length >> 1] ^= 1;
  assert.throws(() => unpack(gz));
});

test('what counts as data: every data file the jobs commit, no code, no build artefact, no logo', () => {
  for (const f of ['api/_data/prices/_index.json', 'api/_data/freshness/fmp.json', 'client/public/universe.json', 'reports/2026-q3.md']) assert.ok(isDataFile(f), f);
  for (const f of ['api/_data/insiders-served.json', 'client/public/domains.json', 'client/public/logos.json', 'client/public/logo.svg', 'config/share-classes.json', 'client/src/data/guru-slugs.js', 'api/_lib/dataStore.js']) assert.ok(!isDataFile(f), f);
  assert.ok(listFiles(root).length > 1000);
});

test('storeConfig: off unless DATA_SOURCE is exactly r2; a near miss is an error, not half a switch', () => {
  assert.equal(storeConfig({}).r2, false);
  assert.equal(storeConfig({ DATA_SOURCE: 'git' }).r2, false);
  assert.throws(() => storeConfig({ DATA_SOURCE: 'R2' }), /must be "r2"/);
  const c = storeConfig({ DATA_SOURCE: 'r2', R2_ACCOUNT_ID: 'abc' });
  assert.equal(c.endpoint, 'https://abc.r2.cloudflarestorage.com');
  assert.deepEqual(c.missing, ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']);
});

test('seed, pull, verify: another checkout becomes the snapshot; a second seed needs force', async (t) => {
  const { client, dirs: [a] } = await started(t, 1);
  assert.deepEqual(Object.fromEntries(listFiles(a).map((f) => [f, get(a, f)])), START);
  assert.equal((await verify({ root: a, client })).ok, true);
  put(a, { 'api/_data/insiders.json': 'other', 'api/_data/new.json': 'n' });
  const v = await verify({ root: a, client });
  assert.deepEqual([v.ok, v.different, v.missing], [false, ['api/_data/insiders.json'], ['api/_data/new.json']]);
  await assert.rejects(seed({ root: a, client, by: 'x', log: quiet }), /already there/);
  await pull({ root: a, client, log: quiet });
  assert.equal(get(a, 'api/_data/new.json'), null, 'the tree is the snapshot: a file it does not hold goes');
  await assert.rejects(seed({ root: tree(t, { 'api/_data/x.json': '1' }), client, by: 'x', force: true, log: quiet }), /holds no data/);
});

test('push stores what the run changed under its paths — and nothing else', async (t) => {
  const { client, dirs: [a, b], log } = await started(t);
  put(a, { 'api/_data/prices/AAPL.json': 'A2', 'api/_data/prices/NEW.json': 'N1', 'api/_data/insiders.json': 'stray' });
  fs.rmSync(path.join(a, 'api/_data/prices/GONE.json'));
  const r = await job(client, a, ['api/_data/prices']);
  assert.equal(r.changed, 3);
  await pull({ root: b, client, log: quiet });
  assert.deepEqual(['AAPL', 'MSFT', 'NEW', 'GONE'].map((s) => get(b, `api/_data/prices/${s}.json`)), ['A2', 'M1', 'N1', null]);
  assert.equal(get(b, 'api/_data/insiders.json'), 'I1', 'a file outside the paths stays as stored');
  const writes = log.filter((l) => l.startsWith('PUT')).length;
  assert.deepEqual(await job(client, b, ['api/_data/prices']), { changed: 0, deploy: false });
  assert.equal(log.filter((l) => l.startsWith('PUT')).length, writes, 'no change, nothing written');
});

test('two jobs from one base: the later one keeps the earlier one\'s files, and its own where both wrote', async (t) => {
  const { client, dirs: [a, b, c] } = await started(t, 3);
  put(a, { 'api/_data/guru-history.json': 'H2', 'api/_data/prices/AAPL.json': 'A-a', 'api/_data/ticker-meta.json': 'T-a' });
  put(b, { 'api/_data/insiders.json': 'I2', 'api/_data/prices/MSFT.json': 'M-b', 'api/_data/ticker-meta.json': 'T-b' });
  await job(client, b, ['api/_data/insiders.json', 'api/_data/prices', 'api/_data/ticker-meta.json']);
  const s = await sync({ root: a, client, paths: ['api/_data/guru-history.json', 'api/_data/prices', 'api/_data/ticker-meta.json'], log: quiet });
  assert.equal(s.taken, 2);
  assert.equal(get(a, 'api/_data/insiders.json'), 'I2', 'the newer insider file is in the tree before the summary is rebuilt');
  await job(client, a, ['api/_data/guru-history.json', 'api/_data/prices', 'api/_data/ticker-meta.json']);
  await pull({ root: c, client, log: quiet });
  assert.deepEqual(Object.fromEntries(listFiles(c).map((f) => [f, get(c, f)])), {
    ...START, 'api/_data/guru-history.json': 'H2', 'api/_data/insiders.json': 'I2', 'api/_data/ticker-meta.json': 'T-a', 'api/_data/prices/AAPL.json': 'A-a', 'api/_data/prices/MSFT.json': 'M-b',
  });
});

test('the pointer moves between the merge and the write: refused by the bucket, merged again, nothing lost', async (t) => {
  const { client, hooks, objects, dirs: [a, b, c] } = await started(t, 3);
  put(a, { 'api/_data/guru-history.json': 'H2' });
  put(b, { 'api/_data/insiders.json': 'I2' });
  hooks.before = async (method, key) => {
    if (method !== 'PUT' || !key.startsWith('snapshots/')) return;
    hooks.before = null;
    await job(client, b, ['api/_data/insiders.json']);
  };
  await job(client, a, ['api/_data/guru-history.json']);
  await pull({ root: c, client, log: quiet });
  assert.deepEqual([get(c, 'api/_data/guru-history.json'), get(c, 'api/_data/insiders.json')], ['H2', 'I2']);
  assert.equal([...objects.keys()].filter((k) => k.startsWith('snapshots/')).length, 3, 'seed, b, a — the refused one is deleted');
});

test('an error on the way is retried; a pointer write whose answer was lost counts once', async (t) => {
  const { client, hooks, dirs: [a, b] } = await started(t);
  put(a, { 'api/_data/insiders.json': 'I2' });
  hooks.fail.push({ method: 'PUT', key: POINTER, status: 503, after: true });
  const r = await job(client, a, ['api/_data/insiders.json']);
  assert.equal(r.changed, 1);
  hooks.fail.push({ method: 'GET', key: POINTER, status: 500 });
  await pull({ root: b, client, log: quiet });
  assert.equal(get(b, 'api/_data/insiders.json'), 'I2');
});

test('a run that lost most of the files is refused; a missing pull too', async (t) => {
  const { client, dirs: [a] } = await started(t, 1);
  fs.rmSync(path.join(a, 'api/_data'), { recursive: true });
  await assert.rejects(job(client, a, ['api/_data']), /refused/);
  await assert.rejects(job(client, tree(t), ['api/_data']), /pull first/);
  await assert.rejects(job(client, a, []), /needs the paths/);
});

test('data-audit.json: each job\'s rows survive the other\'s write', async (t) => {
  const row = (key, n, severity) => ({ key, path: key, metrics: { n }, findings: severity ? [{ rule: 'r', severity, message: 'm' }] : [] });
  const file = (...datasets) => JSON.stringify({ worst: 'ok', datasets });
  const merged = JSON.parse(mergeAudit(Buffer.from(file(row('a', 1), row('b', 1))), Buffer.from(file(row('a', 2), row('b', 1))), Buffer.from(file(row('a', 1), row('b', 2, 'warn')))));
  assert.deepEqual(merged.datasets.map((d) => [d.key, d.metrics.n]), [['a', 2], ['b', 2]]);
  assert.equal(merged.worst, 'warn');
  assert.equal(AUDIT_FILE, 'client/public/data-audit.json');
});

test('snapshots: the newest and the first of each month stay, the live one always', () => {
  const day = (m, d) => `snapshots/2026${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}T010000Z-aaaaaaaa.gz`;
  const keys = [day(1, 3), day(1, 9), day(2, 1), day(2, 2), day(3, 1), day(3, 2), day(3, 3)];
  assert.deepEqual(expired(keys, { newest: 2, months: 24 }), [day(1, 9), day(2, 2)]);
  assert.deepEqual(expired(keys, { newest: 1, months: 0, keep: [day(1, 9)] }).includes(day(1, 9)), false);
  assert.deepEqual(expired(['snapshots/other.gz', 'x']), [], 'only our own names are ever deleted');
});

test('deployments: now, deferred to 12 hours after the last one, or not at all', async (t) => {
  const { client, dirs: [a] } = await started(t, 1);
  const at = (h) => () => new Date(Date.parse('2026-12-30T00:00:00Z') + h * 3600000);
  const step = (body, deploy, h) => (put(a, { 'api/_data/insiders.json': body }), job(client, a, ['api/_data/insiders.json'], { deploy, now: at(h) }));
  assert.equal((await step('1', 'now', 0)).deploy, true);
  assert.equal((await step('2', 'defer', 3)).deploy, false);
  assert.equal((await client.pointer()).deployAt, '2026-12-30T00:00:00.000Z', 'a deferred write does not count as a deployment');
  assert.equal((await step('3', 'defer', 13)).deploy, true);
  assert.equal((await step('4', 'no', 40)).deploy, false);
});

test('vercel-ignore: a deployment a data job asked for is built though the newest commit is a logos one', async () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const ask = (min) => deployRequested({ cfg: { r2: true }, now, client: { pointer: async () => ({ deployAt: new Date(now - min * 60000).toISOString() }) } });
  assert.equal(await ask(2), true);
  assert.equal(await ask(90), false);
  assert.equal(await deployRequested({ cfg: { r2: true }, now, client: { pointer: async () => { throw new Error('down'); } } }), true, 'in doubt, build');
  assert.equal(await deployRequested({ cfg: { r2: false } }), false, 'git is the source: as before');
  assert.equal(decide({ vercelEnv: 'production', message: 'chore: refresh stock logos', previousSha: 'a', changedFiles: ['client/public/logos/A.png'], previousAt: now - 3600000, now })[0], 'skip');
});

const cli = (args, env, cwd = root) => spawnSync(process.execPath, [path.join(root, 'scripts', 'data-store.mjs'), ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('the command: does nothing while git is the source; names what is missing; stores nothing from a branch', () => {
  for (const c of ['pull', 'sync', 'push']) {
    const r = cli([c, 'api/_data'], {});
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /git is the source/);
  }
  const r = cli(['pull'], { DATA_SOURCE: 'r2' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
  const b = cli(['push', 'api/_data'], { DATA_SOURCE: 'r2', R2_ENDPOINT: 'http://127.0.0.1:1', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b', GITHUB_REF_NAME: 'claude/x' });
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /not main — nothing stored/);
});

test('audit-data compares with the snapshot the run pulled, when it pulled one', async (t) => {
  const { client, dirs: [a] } = await started(t, 1);
  const base = readBase(a);
  assert.equal(base.files.get('api/_data/insiders.json').toString(), 'I1');
  assert.equal(base.meta.version, (await client.pointer()).version);
  assert.equal(readBase(tree(t)), null);
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'audit-data.mjs'), 'utf8'), /if \(stored\) return JSON\.parse\(stored\.files\.get\(file\)/);
});

// ------------------------------------------------------------ the wiring
const dir = path.join(root, '.github', 'workflows');
const workflows = Object.fromEntries(fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

test('every job that installs the project gets the data before anything else runs', () => {
  const none = new Set(['metrics.yml']); // reads Supabase only
  for (const [f, yml] of Object.entries(workflows)) {
    if (none.has(f)) continue;
    const parts = yml.split(/run: npm ci\n/).slice(1);
    for (const p of parts) assert.match(p, /^\s*- name: Get the data \(docs\/VERI-DEPOSU\.md\)\n(\s+if: .*\n)?\s+run: node scripts\/data-store\.mjs pull\n\s+env:\n\s+DATA_SOURCE: \$\{\{ vars\.DATA_SOURCE \}\}\n/, f);
  }
});

test('every job that commits data stores it instead when the bucket is the source', () => {
  const committing = Object.entries(workflows).filter(([, y]) => /^ {10}paths='/m.test(y));
  assert.deepEqual(committing.map(([f]) => f).sort(), ['congress.yml', 'consensus.yml', 'fpi.yml', 'insider-raw-backfill.yml', 'insiders-backfill.yml', 'insiders.yml', 'universe.yml']);
  for (const [f, yml] of committing) {
    const step = yml.slice(yml.search(/^ {10}paths='/m));
    const paths = /paths='([^']+)'/.exec(step)[1].split(' ');
    for (const p of paths) assert.ok(isDataFile(p) || listFiles(root, [p]).length || ['api/_data/freshness', 'client/public', 'reports'].includes(p), `${f}: ${p} is not a data path`);
    assert.match(step, /if \[ "\$DATA_SOURCE" = r2 \]; then\n[\s\S]*?node scripts\/data-store\.mjs push (--defer )?\$paths\n[\s\S]*?exit 0/, f);
    assert.ok(step.indexOf('data-store.mjs push') < step.indexOf('git commit -m'), f);
    assert.match(yml, /VERCEL_DEPLOY_HOOK: \$\{\{ secrets\.VERCEL_DEPLOY_HOOK \}\}/, f);
  }
  // a job left out would go on committing data to the public repository
  const others = Object.entries(workflows).filter(([f, y]) => /git commit/.test(y) && !committing.some(([c]) => c === f)).map(([f]) => f);
  assert.deepEqual(others.sort(), ['domains.yml', 'insider-calibration.yml', 'logos.yml'], 'logos, domains and the calibration notes stay in git');
});

test('no workflow uploads the data as an artifact: a public repository\'s artifacts are public', () => {
  for (const [f, yml] of Object.entries(workflows)) for (const m of yml.matchAll(/upload-artifact[\s\S]*?path: (.*)/g)) assert.doesNotMatch(m[1], /_data|client|reports|data-store|\.cache/, f);
});

test('the Vercel build fetches the data first', () => {
  const { buildCommand } = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.ok(buildCommand.indexOf('data-store.mjs pull') > 0 && buildCommand.indexOf('data-store.mjs pull') < buildCommand.indexOf('sanitize-returns'));
});
