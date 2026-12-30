// The site's data outside git: one private Cloudflare R2 bucket.
//
// The code is public (and its GitHub Actions free for that reason); the data
// behind Pro must not be. With DATA_SOURCE=r2 the jobs, the tests and the
// Vercel build read the data files from the bucket and the jobs write them
// back there, instead of committing them. Without it nothing here does
// anything and git stays the source, as before. docs/VERI-DEPOSU.md.
//
// In the bucket:
//   latest.json                the pointer: which snapshot is live
//   snapshots/<time>-<id>.gz   every data file in one archive (~45 MB)
//
// A snapshot is never changed, only replaced: a writer uploads a new one and
// then moves the pointer with If-Match, so of two jobs finishing together one
// is refused, takes the other's files in and tries again. Merging is per file,
// as `git pull --rebase -X theirs` did it: a file this run changed is this
// run's, every other file is the newest one stored.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const POINTER = 'latest.json';
export const AUDIT_FILE = 'client/public/data-audit.json';
// snapshots kept: the newest ones, and the first of each month
export const KEEP_NEWEST = 60;
export const KEEP_MONTHS = 24;
// a snapshot with fewer files than this share of the last one is a broken run
export const MIN_FILES_SHARE = 0.8;
export const DEFER_HOURS = 12;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ what is data
// Build artefacts are made from the data at build time; the logos and the
// company domains are public pictures and names and stay in git.
const DERIVED = new Set(['api/_data/insiders-served.json', 'api/_data/insiders-preview.json']);
const IN_GIT = new Set(['client/public/domains.json', 'client/public/logos.json']);
export function isDataFile(rel) {
  if (DERIVED.has(rel) || IN_GIT.has(rel) || /(^|\/)\.|\.tmp$/.test(rel)) return false;
  return /^api\/_data\/.+/.test(rel) || /^client\/public\/[^/]+\.json$/.test(rel) || /^reports\/.+\.(md|json|pdf)$/.test(rel);
}

// The data files in the working tree, under `paths` (files or directories)
// when given: ['api/_data/prices/AAPL.json', …], sorted.
export function listFiles(root, paths = ['api/_data', 'client/public', 'reports']) {
  const out = new Set();
  const walk = (rel) => {
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (!st.isDirectory()) {
      if (isDataFile(rel)) out.add(rel);
      return;
    }
    if (rel === 'client/public/logos') return;
    for (const f of fs.readdirSync(abs)) walk(`${rel}/${f}`);
  };
  for (const p of paths) walk(p.replace(/\/+$/, ''));
  return [...out].sort();
}
const within = (rel, paths) => paths.some((p) => rel === p.replace(/\/+$/, '') || rel.startsWith(`${p.replace(/\/+$/, '')}/`));

// ------------------------------------------------------------ the archive
// gzip of one JSON line ([[path, bytes, sha256], …]) and the files after it.
export function pack(files) {
  const names = [...files.keys()].sort();
  const head = JSON.stringify(names.map((n) => [n, files.get(n).length, sha256(files.get(n))]));
  return zlib.gzipSync(Buffer.concat([Buffer.from(`${head}\n`), ...names.map((n) => files.get(n))]));
}

// Every file is checked against its hash; a path that is not a data path is
// refused, so an archive can never write over code.
export function unpack(gz) {
  const buf = zlib.gunzipSync(gz, { maxOutputLength: 2 ** 31 });
  const nl = buf.indexOf(10);
  if (nl < 0) throw new Error('data store: the archive has no header');
  const files = new Map();
  let at = nl + 1;
  for (const [name, size, hash] of JSON.parse(buf.subarray(0, nl).toString('utf8'))) {
    if (!isDataFile(name) || name.split('/').includes('..')) throw new Error(`data store: unexpected path in the archive: ${name}`);
    const body = buf.subarray(at, at + size);
    if (body.length !== size || sha256(body) !== hash) throw new Error(`data store: ${name} is damaged in the archive`);
    files.set(name, body);
    at += size;
  }
  if (at !== buf.length) throw new Error('data store: the archive is longer than its header says');
  return files;
}

// ------------------------------------------------------------ S3 requests
const encodeKey = (k) => k.split('/').map(encodeURIComponent).join('/');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();

// AWS Signature Version 4 over the headers given (plus host and x-amz-*).
export function sign({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region = 'auto', now = new Date() }) {
  const u = new URL(url);
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const all = { ...headers, host: u.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': time };
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const names = Object.keys(lower).sort();
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = [...u.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const canonical = [method, u.pathname, query, ...names.map((n) => `${n}:${lower[n]}`), '', names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', time, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  delete lower.host; // fetch sets it itself
  return { ...lower, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

// { r2, missing, endpoint, bucket, … } from the environment.
export function storeConfig(env = process.env) {
  const source = String(env.DATA_SOURCE || 'git');
  // the workflows compare the same variable in the shell: "R2" or "r2 " there
  // would commit to git what this script read from the bucket
  if (!['git', 'r2'].includes(source)) throw new Error(`data store: DATA_SOURCE must be "r2" or "git" (or unset), not "${source}"`);
  const r2 = source === 'r2';
  const get = (k) => String(env[k] || '').trim();
  const endpoint = (get('R2_ENDPOINT') || (get('R2_ACCOUNT_ID') ? `https://${get('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '');
  const missing = [];
  if (!endpoint) missing.push('R2_ACCOUNT_ID');
  for (const k of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) if (!get(k)) missing.push(k);
  return { r2, missing, endpoint, bucket: get('R2_BUCKET') || 'fundocap-data', accessKeyId: get('R2_ACCESS_KEY_ID'), secretAccessKey: get('R2_SECRET_ACCESS_KEY') };
}

export class Conflict extends Error {}

export function bucketClient(cfg, { fetchImpl = fetch, tries = 4, waitMs = 1500 } = {}) {
  const request = async (method, key, { body = null, headers = {}, query = '', ok = [200] } = {}) => {
    const url = `${cfg.endpoint}/${cfg.bucket}${key ? `/${encodeKey(key)}` : ''}${query}`;
    const payloadHash = sha256(body || '');
    for (let n = 1; ; n++) {
      let r;
      let failure;
      try {
        const signed = sign({ method, url, headers, payloadHash, accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey });
        r = await fetchImpl(url, { method, headers: signed, body: body || undefined, signal: AbortSignal.timeout(180000) });
        const data = Buffer.from(await r.arrayBuffer());
        if (ok.includes(r.status)) return { status: r.status, etag: r.headers.get('etag'), body: data };
        if (r.status === 412 || r.status === 409) throw new Conflict(`${key}: somebody else wrote it first`);
        failure = `HTTP ${r.status} ${(/<Code>([^<]+)/.exec(data.toString('utf8', 0, 2000)) || [])[1] || ''}`.trim();
        if (r.status < 500 && r.status !== 429) throw Object.assign(new Error(`data store: ${method} ${key || cfg.bucket}: ${failure}`), { final: true });
      } catch (e) {
        if (e instanceof Conflict || e.final) throw e;
        failure = failure || String(e.cause?.code || e.message);
      }
      if (n >= tries) throw new Error(`data store: ${method} ${key || cfg.bucket}: ${failure} (${n} attempts)`);
      await sleep(waitMs * 2 ** (n - 1));
    }
  };
  return {
    async pointer() {
      const r = await request('GET', POINTER, { ok: [200, 404] });
      return r.status === 404 ? null : { ...JSON.parse(r.body.toString('utf8')), etag: r.etag };
    },
    async snapshot(p) {
      const { body } = await request('GET', p.key);
      if (sha256(body) !== p.sha256) throw new Error(`data store: ${p.key} does not match the pointer's hash`);
      return body;
    },
    putSnapshot: (key, body) => request('PUT', key, { body, headers: { 'content-type': 'application/gzip' } }),
    // moves the pointer only if it still is the one `etag` names (null: there is none yet)
    async movePointer(next, etag) {
      const body = Buffer.from(JSON.stringify(next));
      try {
        await request('PUT', POINTER, { body, headers: { 'content-type': 'application/json', ...(etag ? { 'if-match': etag } : { 'if-none-match': '*' }) } });
      } catch (e) {
        // an answer lost on the way: the retry meets our own write
        if (e instanceof Conflict && (await this.pointer())?.version === next.version) return;
        throw e;
      }
    },
    async list() {
      const out = [];
      let token = '';
      do {
        const { body } = await request('GET', '', { query: `?list-type=2&prefix=${encodeURIComponent('snapshots/')}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}` });
        const xml = body.toString('utf8');
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) out.push(m[1]);
        token = /<IsTruncated>true/.test(xml) ? (/<NextContinuationToken>([^<]+)/.exec(xml) || [])[1] || '' : '';
      } while (token);
      return out.sort();
    },
    remove: (key) => request('DELETE', key, { ok: [200, 204, 404] }),
  };
}

// The snapshots to delete: all but the newest, the first of each month and
// the ones named (the live one and the one before it).
export function expired(keys, { keep = [], newest = KEEP_NEWEST, months = KEEP_MONTHS } = {}) {
  const sorted = keys.filter((k) => /^snapshots\/\d{8}T/.test(k)).sort();
  const firsts = new Map();
  for (const k of sorted) if (!firsts.has(k.slice(10, 16))) firsts.set(k.slice(10, 16), k);
  const kept = new Set([...keep, ...(newest ? sorted.slice(-newest) : []), ...(months ? [...firsts.values()].slice(-months) : [])]);
  return sorted.filter((k) => !kept.has(k));
}

// ------------------------------------------------------------ the run's base
// What this run started from: the snapshot it pulled, kept on disk, so a later
// step (another process) can tell what the run changed.
const baseDir = (root) => path.join(root, '.cache', 'data-store');
export function readBase(root) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(baseDir(root), 'base.json'), 'utf8'));
    return { meta, files: unpack(fs.readFileSync(path.join(baseDir(root), 'base.gz'))) };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
function writeBase(root, meta, gz) {
  fs.mkdirSync(baseDir(root), { recursive: true });
  fs.writeFileSync(path.join(baseDir(root), 'base.gz'), gz);
  fs.writeFileSync(path.join(baseDir(root), 'base.json'), JSON.stringify(meta));
}
const readFile = (root, rel) => {
  try {
    return fs.readFileSync(path.join(root, rel));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};
const writeFile = (root, rel, body) => {
  const abs = path.join(root, rel);
  if (body === null) return fs.rmSync(abs, { force: true });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return fs.writeFileSync(abs, body);
};
const same = (a, b) => (a && b ? a.equals(b) : !a && !b);

// The audit report is the one file several jobs share, each owning its rows
// (scripts/audit-data.mjs). A row this run changed is this run's; the others
// are the stored ones.
export function mergeAudit(base, mine, theirs) {
  try {
    const rows = (b) => new Map((b ? JSON.parse(b.toString('utf8')).datasets : []).map((d) => [d.key, d]));
    const [b, m, t] = [rows(base), rows(mine), rows(theirs)];
    const str = (x) => JSON.stringify(x ?? null);
    const datasets = [...new Set([...m.keys(), ...t.keys()])]
      .map((k) => (str(m.get(k)) !== str(b.get(k)) ? m.get(k) : t.get(k)))
      .filter(Boolean);
    const rank = ['ok', 'info', 'warn', 'error'];
    const worst = datasets.flatMap((d) => d.findings || []).reduce((w, f) => (rank.indexOf(f.severity) > rank.indexOf(w) ? f.severity : w), 'ok');
    return Buffer.from(`${JSON.stringify({ worst, datasets }, null, 2)}\n`);
  } catch {
    return mine;
  }
}

// ------------------------------------------------------------ the commands
// The live snapshot into the working tree. A data file that is not in it goes:
// the tree is the snapshot, whatever the checkout held.
export async function pull({ root, client, log = console.log }) {
  const p = await client.pointer();
  if (!p) throw new Error('data store: the bucket holds no data yet — run the "Data store" workflow with "seed" first');
  const gz = await client.snapshot(p);
  const files = unpack(gz);
  for (const rel of listFiles(root)) if (!files.has(rel)) writeFile(root, rel, null);
  let written = 0;
  for (const [rel, body] of files) {
    if (same(readFile(root, rel), body)) continue;
    writeFile(root, rel, body);
    written++;
  }
  writeBase(root, p, gz);
  log(`data store: ${files.size} files of ${p.version} (${p.by}, ${p.createdAt}), ${written} written`);
  return { pointer: p, files: files.size, written };
}

// Files stored by other jobs since this run started, into the working tree;
// what this run changed under `paths` stays. The base becomes the live one.
export async function sync({ root, client, paths, log = console.log }) {
  const base = readBase(root);
  if (!base) throw new Error('data store: nothing pulled in this run — pull first');
  const p = await client.pointer();
  if (!p) throw new Error('data store: the pointer is gone from the bucket');
  if (p.version === base.meta.version) return { base: { meta: p, files: base.files }, taken: 0 };
  const gz = await client.snapshot(p);
  const theirs = unpack(gz);
  let taken = 0;
  let kept = 0;
  for (const rel of new Set([...base.files.keys(), ...theirs.keys()])) {
    const was = base.files.get(rel) || null;
    const now = theirs.get(rel) || null;
    if (same(was, now)) continue;
    const mine = readFile(root, rel);
    if (within(rel, paths) && !same(mine, was)) {
      kept++;
      if (rel === AUDIT_FILE && mine && now) writeFile(root, rel, mergeAudit(was, mine, now));
      continue;
    }
    writeFile(root, rel, now);
    taken++;
  }
  writeBase(root, p, gz);
  log(`data store: another job stored ${p.version} (${p.by}) meanwhile — ${taken} of its files taken, ${kept} changed by both and kept from this run`);
  return { base: { meta: p, files: theirs }, taken };
}

const newVersion = (now) => `${now.toISOString().replace(/[-:]|\.\d{3}/g, '')}-${crypto.randomBytes(4).toString('hex')}`;

// Stores what this run changed under `paths`. `deploy`: 'now', 'defer' (only
// when the last one is DEFER_HOURS old) or 'no'. Returns { changed, deploy }.
export async function push({ root, client, paths, by, deploy = 'now', allowShrink = false, now = () => new Date(), log = console.log, attempts = 6, waitMs = 2000 }) {
  if (!paths?.length) throw new Error('data store: push needs the paths this job writes');
  for (let n = 1; ; n++) {
    const { base } = await sync({ root, client, paths, log });
    const next = new Map(base.files);
    let changed = 0;
    const mine = new Set(listFiles(root, paths));
    for (const rel of mine) {
      const body = readFile(root, rel);
      if (same(body, next.get(rel))) continue;
      next.set(rel, body);
      changed++;
    }
    for (const rel of base.files.keys()) {
      if (!within(rel, paths) || mine.has(rel)) continue;
      next.delete(rel);
      changed++;
    }
    if (!changed) {
      log('data store: no changes');
      return { changed: 0, deploy: false };
    }
    if (!allowShrink && next.size < base.files.size * MIN_FILES_SHARE) throw new Error(`data store: refused — ${next.size} files where ${base.files.size} were stored`);
    const at = now();
    const last = Date.parse(base.meta.deployAt || '') || 0;
    const willDeploy = deploy === 'now' || (deploy === 'defer' && at.getTime() - last > DEFER_HOURS * 3600000);
    const version = newVersion(at);
    const gz = pack(next);
    const pointer = {
      version,
      key: `snapshots/${version}.gz`,
      sha256: sha256(gz),
      bytes: gz.length,
      files: next.size,
      createdAt: at.toISOString(),
      by,
      previous: base.meta.key,
      deployAt: willDeploy ? at.toISOString() : base.meta.deployAt || null,
    };
    await client.putSnapshot(pointer.key, gz);
    try {
      await client.movePointer(pointer, base.meta.etag);
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      await client.remove(pointer.key).catch(() => {});
      if (n >= attempts) throw new Error(`data store: the pointer moved ${n} times under this run`);
      log(`data store: attempt ${n} lost to another job, merging again…`);
      await sleep(waitMs * n);
      continue;
    }
    writeBase(root, { ...pointer, etag: (await client.pointer())?.etag }, gz);
    log(`data store: ${version} stored — ${changed} file(s) changed, ${next.size} in all, ${(gz.length / 1e6).toFixed(1)} MB`);
    try {
      const old = expired(await client.list(), { keep: [pointer.key, base.meta.key] });
      for (const k of old) await client.remove(k);
      if (old.length) log(`data store: ${old.length} old snapshot(s) deleted`);
    } catch (e) {
      log(`::warning::data store: old snapshots not cleaned up: ${e.message}`);
    }
    return { changed, deploy: willDeploy, pointer };
  }
}

// The working tree as the first snapshot, or (force) as the next one whole.
export async function seed({ root, client, by, force = false, now = () => new Date(), log = console.log }) {
  const have = await client.pointer();
  if (have && !force) throw new Error(`data store: ${have.version} is already there (${have.by}, ${have.createdAt}); seed over it only with force`);
  const files = new Map(listFiles(root).map((rel) => [rel, readFile(root, rel)]));
  if (!files.has('api/_data/guru-history.json') || !files.has('client/public/consensus.json')) throw new Error('data store: this checkout holds no data to seed from');
  const at = now();
  const version = newVersion(at);
  const gz = pack(files);
  const pointer = { version, key: `snapshots/${version}.gz`, sha256: sha256(gz), bytes: gz.length, files: files.size, createdAt: at.toISOString(), by, previous: have?.key || null, deployAt: have?.deployAt || null };
  await client.putSnapshot(pointer.key, gz);
  await client.movePointer(pointer, have?.etag || null);
  log(`data store: seeded ${version} — ${files.size} files, ${(gz.length / 1e6).toFixed(1)} MB`);
  return pointer;
}

// The live snapshot against the working tree, byte for byte.
export async function verify({ root, client }) {
  const p = await client.pointer();
  if (!p) throw new Error('data store: the bucket holds no data yet');
  const files = unpack(await client.snapshot(p));
  const here = new Set(listFiles(root));
  const missing = [...here].filter((f) => !files.has(f));
  const extra = [...files.keys()].filter((f) => !here.has(f));
  const different = [...here].filter((f) => files.has(f) && !same(files.get(f), readFile(root, f)));
  return { pointer: p, files: files.size, missing, extra, different, ok: !missing.length && !extra.length && !different.length };
}
