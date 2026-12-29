import fs from 'node:fs';
import path from 'node:path';
import { render, preload } from '../client/dist/server/entry-server.js';
import { matchRoute, CACHE, readStatic } from './_lib/ssr/routes.js';
import { siteUrl } from './_lib/site.js';
import { applySecurityHeaders } from './_lib/securityHeaders.js';
import { splitLang, withLang, preferredLang } from '../client/src/lib/locale.js';

// Server-side rendering for every public page. vercel.json rewrites all
// non-API, non-static paths here (`__path` carries the original path).
//
//   /manager/123        → 302 /en/manager/123  (cookie → country → Accept-Language)
//   /en/manager/123     → full HTML: <head> metadata + rendered app + dehydrated
//                         query state, cached at the CDN per page kind
//
// The template is client/dist/server/template.html: the build moves Vite's
// index.html there (scripts/ssr-template.mjs) so the web root holds no
// index.html for the platform to serve in place of this function.
let templateCache = null;
function template() {
  if (!templateCache) {
    templateCache = fs.readFileSync(path.join(process.cwd(), 'client', 'dist', 'server', 'template.html'), 'utf8');
  }
  return templateCache;
}

const cookie = (req, name) => {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers?.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
};

const safeJson = (obj) =>
  JSON.stringify(obj).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export default async function handler(req, res) {
  applySecurityHeaders(res);
  const rawUrl = String(req.url || '/');
  const qIndex = rawUrl.indexOf('?');
  const search = qIndex >= 0 ? rawUrl.slice(qIndex) : '';
  const qs = new URLSearchParams(search);
  let pathname = qs.get('__path');
  pathname = pathname != null ? `/${String(pathname).replace(/^\/+/, '')}` : rawUrl.split('?')[0];
  // Vercel also passes the rewrite's :path* segment as ?path=, a copy of
  // __path; it must not leak into a redirect (/tr/guru/berkshire-hathaway →
  // …-warren-buffett?path=tr%2Fguru%2F…). A visitor's own ?path= is kept.
  if (qs.get('__path') != null && qs.get('path') === qs.get('__path')) qs.delete('path');
  qs.delete('__path');
  const cleanSearch = qs.toString() ? `?${qs.toString()}` : '';

  const { lang, path: bare } = splitLang(pathname);
  // A file that is not in the build (a manifest the weekly job has not
  // written yet, a stray /foo.json) reaches the renderer through the
  // catch-all. Sending it through the language redirect and then rendering
  // the 404 page as HTML answers a fetch() with a page it cannot parse and
  // holds a browser's network-idle for the whole round trip. A path with a
  // file extension is not a page: a plain 404, no redirect, no render.
  if (/\.[a-z0-9]{1,8}$/i.test(bare) && !/\.html?$/i.test(bare)) {
    res.statusCode = 404;
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Not found');
  }
  if (!lang) {
    const pick = preferredLang({
      cookie: cookie(req, 'lang'),
      country: String(req.headers['x-vercel-ip-country'] || '').toUpperCase() || null,
      acceptLanguage: req.headers['accept-language'],
    });
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Accept-Language');
    res.statusCode = 302;
    res.setHeader('Location', withLang(pick, bare) + cleanSearch);
    return res.end();
  }

  const origin = siteUrl(req);
  const matched = matchRoute(bare, cleanSearch, lang);
  let seeds = [];
  let status = 200;
  // The loader said the entity does not exist (an unknown symbol, fund,
  // member, report): the page that answers is the generic "not found" one —
  // noindex, no structured data — not the entity template around a name
  // nobody has. A loader that merely ran out of time says `transient` and
  // keeps the normal page, which the browser then fills in.
  let notFound = false;
  let cache = CACHE.none;
  if (matched) {
    try {
      // the visitor's country rides along for loaders whose answer depends on it (pricing)
      const out = await matched.route.load({ ...matched.params, _country: String(req.headers['x-vercel-ip-country'] || '').toUpperCase() });
      if (Array.isArray(out)) seeds = out;
      else {
        if (out.redirect) {
          res.setHeader('Cache-Control', CACHE.day);
          res.statusCode = out.status || 301;
          res.setHeader('Location', withLang(lang, out.redirect) + cleanSearch);
          return res.end();
        }
        seeds = out.seeds || [];
        if (out.status) status = out.status;
        if (out.status === 404 && !out.transient) notFound = true;
      }
    } catch (e) {
      console.error('ssr loader failed', bare, e?.message || e);
    }
    const policy = typeof matched.route.cache === 'function' ? matched.route.cache() : matched.route.cache;
    cache = CACHE[policy] || CACHE.none;
  } else {
    status = 404;
  }

  // the fund count is in the menu of every page: the server HTML states it
  // from the same file the browser then fetches (/universe-summary.json)
  if (!seeds.some(([k]) => k?.[0] === 'universe-summary')) {
    const s = readStatic('universe-summary.json');
    if (s) seeds = [...seeds, [['universe-summary'], s]];
  }
  // the footer's split-table date, likewise on every page
  const splits = readStatic('splits-status.json');
  if (splits) seeds = [...seeds, [['splits-status'], splits]];

  let rendered;
  try {
    await preload();
    rendered = render({ lang, url: bare + cleanSearch, seeds, siteUrl: origin, notFound });
  } catch (e) {
    // never leave a crawler with a 500: fall back to the client-rendered shell
    console.error('ssr render failed', bare, e?.stack || e);
    rendered = { html: '', head: '', state: null };
    cache = CACHE.none;
  }

  const html = template()
    // functions, not strings: "$&" or "$'" in an issuer's name is a pattern in
    // a replacement string and would paste the template into the page
    .replace('%LANG%', () => lang)
    .replace('<!--app-head-->', () => rendered.head)
    .replace('<!--app-html-->', () => rendered.html)
    .replace(
      '<script type="module"',
      () => `<script>window.__STATE__=${safeJson(rendered.state)}${notFound ? ';window.__NOT_FOUND__=true' : ''}</script>\n    <script type="module"`
    );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', status === 200 ? cache : 'no-store');
  res.setHeader('Vary', 'Accept-Encoding');
  res.statusCode = status;
  res.end(html);
}
