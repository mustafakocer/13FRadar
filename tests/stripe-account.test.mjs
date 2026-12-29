// The Stripe account check (STRIPE_ACCOUNT_ID): which account the secret key
// belongs to, and what /api/checkout and /api/portal do when it is not the
// expected one. Stripe and Supabase are local stand-ins; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const USER = '11111111-2222-4333-8444-555555555555';
const OURS = 'acct_1FundoCapOwn';
const OTHER = 'acct_1OtherBusiness';

// ---- Stripe stand-in: the key's account is `stripeState.account` -----------
const stripeState = { account: OURS, accountDown: false };
const stripeCalls = [];
const stripe = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    stripeCalls.push(`${req.method} ${req.url.split('?')[0]}`);
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== 'Bearer sk_test_x') return json(401, { error: { message: 'bad key' } });
    if (req.method === 'GET' && req.url === '/v1/account') {
      if (stripeState.accountDown) return json(500, { error: { message: 'down' } });
      return json(200, { id: stripeState.account, object: 'account' });
    }
    if (req.method === 'GET' && stripeState.sub && req.url === `/v1/subscriptions/${stripeState.sub.id}`) return json(200, stripeState.sub);
    if (req.method === 'GET' && req.url.startsWith('/v1/charges?')) return json(200, { data: stripeState.charges || [] });
    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') return json(200, { id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
    if (req.method === 'POST' && req.url === '/v1/billing_portal/sessions') return json(200, { url: 'https://billing.stripe.test/p_1' });
    json(404, { error: { message: `no route ${req.method} ${req.url}` } });
  });
});

// ---- Supabase stand-in: one signed-in free user with a customer id ----------
const synced = [];
const supabase = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (u.pathname === '/auth/v1/user') return json(200, { id: USER, email: 'buyer@example.com' });
    if (u.pathname === '/rest/v1/rpc/is_pro') return json(200, false);
    if (u.pathname === '/rest/v1/rpc/apply_stripe_event') {
      synced.push(JSON.parse(body));
      return json(200, 'applied');
    }
    if (u.pathname === '/rest/v1/profiles') return json(200, [{ stripe_customer_id: 'cus_1', stripe_subscription_id: stripeState.sub?.id || null }]);
    json(404, {});
  });
});

const listen = (srv) =>
  new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${srv.address().port}`)));

process.env.STRIPE_API_BASE = await listen(stripe);
process.env.SUPABASE_URL = await listen(supabase);
process.env.SUPABASE_ANON_KEY = 'anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc-key';
process.env.STRIPE_SECRET_KEY = 'sk_test_x';
for (const k of Object.keys(process.env)) if (k.startsWith('STRIPE_PRICE_')) delete process.env[k];
process.env.STRIPE_PRICE_MONTHLY = 'price_m';
process.env.SITE_URL = 'https://www.fundocap.co';
delete process.env.META_PIXEL_ID;
delete process.env.STRIPE_ACCOUNT_ID;

const lib = await import('../api/_lib/stripe.js');
const { default: checkout } = await import('../api/_handlers/checkout.js');
const { default: portal } = await import('../api/_handlers/portal.js');

test.after(() => {
  stripe.close();
  supabase.close();
});

// console.error / console.warn lines written while `fn` runs
async function captureLogs(fn) {
  const lines = [];
  const { error, warn } = console;
  console.error = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = error;
    console.warn = warn;
  }
}

function call(handler, query = {}) {
  const req = { method: 'POST', query, headers: { authorization: 'Bearer user-token' } };
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      setHeader() {},
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        resolve({ status: this.statusCode, body: b });
      },
    };
    handler(req, res);
  });
}

function setup({ expected, account = OURS, down = false } = {}) {
  if (expected === undefined) delete process.env.STRIPE_ACCOUNT_ID;
  else process.env.STRIPE_ACCOUNT_ID = expected;
  stripeState.account = account;
  stripeState.accountDown = down;
  lib.resetStripeAccountCache();
  stripeCalls.length = 0;
}

test('checkStripeAccount: matching account → ok, asked once and remembered', async () => {
  setup({ expected: OURS });
  assert.deepEqual(await lib.checkStripeAccount('t'), { ok: true });
  assert.deepEqual(await lib.checkStripeAccount('t'), { ok: true });
  assert.equal(stripeCalls.filter((c) => c === 'GET /v1/account').length, 1);
});

test('checkStripeAccount: the key belongs to another account → refused and logged with both ids', async () => {
  setup({ expected: OURS, account: OTHER });
  const { result, lines } = await captureLogs(() => lib.checkStripeAccount('checkout'));
  assert.deepEqual(result, { ok: false, reason: 'stripe-account-mismatch', expected: OURS, actual: OTHER });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /ACCOUNT MISMATCH at checkout/);
  assert.ok(lines[0].includes(OURS) && lines[0].includes(OTHER));
  assert.ok(!lines[0].includes('sk_test_x'), 'the key itself is never logged');
});

test('checkStripeAccount: Stripe cannot be asked → refused (fails closed)', async () => {
  setup({ expected: OURS, down: true });
  const { result } = await captureLogs(() => lib.checkStripeAccount('t'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stripe-account-unverified');
});

test('checkStripeAccount: a malformed STRIPE_ACCOUNT_ID → refused without asking Stripe', async () => {
  setup({ expected: 'MasaQR' });
  const { result } = await captureLogs(() => lib.checkStripeAccount('t'));
  assert.equal(result.reason, 'stripe-account-misconfigured');
  assert.equal(stripeCalls.length, 0);
});

test('checkStripeAccount: STRIPE_ACCOUNT_ID unset → skipped with one warning, Stripe not asked', async () => {
  setup({});
  const { result, lines } = await captureLogs(async () => [await lib.checkStripeAccount('a'), await lib.checkStripeAccount('b')]);
  assert.deepEqual(result, [{ ok: true, skipped: true }, { ok: true, skipped: true }]);
  assert.equal(lines.length, 1);
  assert.equal(stripeCalls.length, 0);
});

test('eventAccountMismatch: only an event naming another account', () => {
  const env = { STRIPE_ACCOUNT_ID: OURS };
  assert.equal(lib.eventAccountMismatch({ id: 'evt_1' }, env), false);
  assert.equal(lib.eventAccountMismatch({ id: 'evt_1', account: OURS }, env), false);
  assert.equal(lib.eventAccountMismatch({ id: 'evt_1', account: OTHER }, env), true);
  assert.equal(lib.eventAccountMismatch({ id: 'evt_1', account: OTHER }, {}), false);
});

test('/api/checkout on the expected account → a session is created', async () => {
  setup({ expected: OURS });
  const r = await call(checkout, { cycle: 'm' });
  assert.equal(r.status, 200);
  assert.equal(r.body.url, 'https://checkout.stripe.test/cs_1');
  assert.ok(stripeCalls.includes('POST /v1/checkout/sessions'));
});

test('/api/checkout with a live subscription → the portal, not a second subscription', async () => {
  setup({ expected: OURS });
  const live = { id: 'sub_1', customer: 'cus_1', status: 'past_due', items: { data: [{ price: { id: 'price_m' } }] } };
  try {
    for (const [sub, portal] of [
      [live, true],
      [{ ...live, status: 'active', cancel_at_period_end: true }, false],
      [{ ...live, status: 'canceled' }, false],
      [{ ...live, customer: 'cus_else' }, false],
    ]) {
      stripeState.sub = sub;
      stripeCalls.length = 0;
      const r = await call(checkout, { cycle: 'm' });
      assert.equal(r.status, 200);
      assert.equal(stripeCalls.includes('POST /v1/billing_portal/sessions'), portal, JSON.stringify(sub));
      assert.equal(stripeCalls.includes('POST /v1/checkout/sessions'), !portal, JSON.stringify(sub));
    }
  } finally {
    stripeState.sub = null;
  }
});

test('/api/checkout when Stripe says paid and we do not: the profile is brought in line, nothing is sold', async () => {
  setup({ expected: OURS });
  const now = Math.floor(Date.now() / 1000);
  const start = now - 5 * 86400;
  const sub = { id: 'sub_1', customer: 'cus_1', status: 'active', items: { data: [{ price: { id: 'price_m' }, current_period_start: start, current_period_end: now + 25 * 86400 }] }, current_period_start: start, current_period_end: now + 25 * 86400 };
  const run = async (charges, s = sub) => {
    Object.assign(stripeState, { sub: s, charges });
    stripeCalls.length = 0;
    synced.length = 0;
    const r = await call(checkout, { cycle: 'm' });
    assert.equal(r.status, 200);
    return { ...r.body, sold: stripeCalls.includes('POST /v1/checkout/sessions'), writes: synced.length };
  };
  try {
    const paid = await run([{ id: 'ch_1', created: start }, { id: 'ch_0', created: start - 30 * 86400, refunded: true }]);
    assert.deepEqual([paid.synced, paid.sold, paid.writes], [true, false, 1]);
    assert.equal(synced[0].p_user_id, USER);
    assert.deepEqual(synced[0].p_patch, { plan: 'pro', plan_expires: new Date((now + 25 * 86400) * 1000).toISOString() });
    // this period's money went back: Pro is not given away, a purchase is
    for (const undone of [{ refunded: true }, { disputed: true }]) {
      const r = await run([{ id: 'ch_1', created: start, ...undone }]);
      assert.deepEqual([r.synced, r.sold, r.writes], [undefined, true, 0], JSON.stringify(undone));
    }
    // unpaid: the portal, and nothing is written
    const due = await run([], { ...sub, status: 'past_due' });
    assert.deepEqual([due.portal, due.sold, due.writes], [true, false, 0]);
    // another product's or another customer's subscription grants nothing
    for (const s of [{ ...sub, customer: 'cus_else' }, { ...sub, items: { data: [{ price: { id: 'price_other' } }] } }]) assert.equal((await run([], s)).writes, 0);
  } finally {
    Object.assign(stripeState, { sub: null, charges: null });
  }
});

test('/api/checkout with a key of another account → 500, no session is created', async () => {
  setup({ expected: OURS, account: OTHER });
  const { result: r } = await captureLogs(() => call(checkout, { cycle: 'm' }));
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'stripe-account-mismatch');
  assert.equal(stripeCalls.includes('POST /v1/checkout/sessions'), false);
});

test('/api/portal with a key of another account → 500, no portal session', async () => {
  setup({ expected: OURS, account: OTHER });
  const { result: r } = await captureLogs(() => call(portal));
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'stripe-account-mismatch');
  assert.equal(stripeCalls.includes('POST /v1/billing_portal/sessions'), false);
  setup({ expected: OURS });
  const ok = await call(portal);
  assert.equal(ok.status, 200);
});
