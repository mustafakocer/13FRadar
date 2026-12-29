import { applyStripeEvent, getUser, getProfile, noStore } from '../_lib/auth.js';
import { hasStripe, stripeGet, stripePost, checkStripeAccount, periodStartOf, planForSubscription, subscriptionOwner } from '../_lib/stripe.js';
import { siteUrl } from '../_lib/site.js';
import { planCatalog } from '../_lib/plans.js';
import { metaConfigured, sendMetaEvent, browserContext, cleanEventId } from '../_lib/metaCapi.js';

// POST /api/checkout?cycle=m|y  (bearer token required)
// Creates a Stripe Checkout session for the signed-in user and returns its
// URL. The price — region and currency — is the one /api/plans showed this
// visitor (api/_lib/plans.js, from Vercel's IP country header), so the
// amount on the page is the amount charged. Stripe sends the customer back
// to /checkout/success or /checkout/cancel.
//
// An account that is not Pro can still have a live subscription, and a second
// checkout would bill it twice:
//   unpaid   the card failed and the grace ran out → the Stripe portal, where
//            the card is fixed
//   paid     Stripe says active, we do not: a webhook never arrived → the
//            profile is brought in line with the subscription, no purchase
//   neither  ended, set to end, or this period's payment was refunded or
//            disputed (then "active" is not paid) → an ordinary purchase
//
// Meta (only with ?mc=1, sent when the visitor accepted marketing cookies):
// &eid= the InitiateCheckout event id the browser's fbq() used, &fbp= &fbc=
// the _fbp/_fbc cookies, &url= the page. InitiateCheckout goes to the
// Conversions API here; the browser context rides on the session metadata so
// the webhook can report the Purchase (stripe-webhook.js).
const CHARGE_SLACK_SEC = 3600; // as in stripe-webhook.js

// 'unpaid' | 'paid' | null, with the subscription read from Stripe.
async function liveSubscription(id, customer) {
  try {
    const sub = await stripeGet(`/v1/subscriptions/${id}`);
    const owner = typeof sub?.customer === 'string' ? sub.customer : sub?.customer?.id;
    if (owner !== customer || subscriptionOwner(sub) !== 'own' || sub.cancel_at_period_end || sub.cancel_at) return { state: null };
    if (['past_due', 'unpaid'].includes(sub.status)) return { state: 'unpaid', sub };
    if (!['active', 'trialing'].includes(sub.status)) return { state: null };
    const start = Number(periodStartOf(sub)) || 0;
    const charges = (await stripeGet(`/v1/charges?customer=${encodeURIComponent(customer)}&limit=20`))?.data || [];
    const undone = charges.find((c) => (c.refunded || c.disputed) && Number(c.created) >= start - CHARGE_SLACK_SEC);
    if (undone) {
      console.warn(`checkout: subscription ${id} is ${sub.status} but its charge ${undone.id} was ${undone.refunded ? 'refunded' : 'disputed'} — cancel it in Stripe, or it renews next to the new one`);
      return { state: null };
    }
    return { state: 'paid', sub };
  } catch (err) {
    // deleted long ago, or Stripe is down (then the session below fails too)
    console.warn(`checkout: subscription ${id} could not be read: ${err.message || err}`);
    return { state: null };
  }
}

export default async function handler(req, res) {
  noStore(res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!hasStripe()) return res.status(503).json({ error: 'not-configured' });

  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'sign-in-required' });
  if (user.pro) return res.status(409).json({ error: 'already-pro' });

  const cycle = req.query.cycle === 'y' ? 'y' : 'm';
  const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
  const catalog = await planCatalog(country);
  const price = catalog.priceIds[cycle];
  if (!price) return res.status(503).json({ error: 'not-configured' });

  // the key must open the checkout on FundoCap's own Stripe account
  // (STRIPE_ACCOUNT_ID); a mismatch is logged and no session is created
  const account = await checkStripeAccount('checkout');
  if (!account.ok) return res.status(500).json({ error: account.reason });

  // never the Host header: Stripe sends the buyer back to this origin
  const origin = siteUrl(req);

  try {
    let customer = null;
    let subscription = null;
    try {
      const p = await getProfile(user.id, 'stripe_customer_id,stripe_subscription_id');
      customer = p?.stripe_customer_id || null;
      subscription = p?.stripe_subscription_id || null;
    } catch {
      /* column may not exist yet */
    }
    if (customer && subscription) {
      const live = await liveSubscription(subscription, customer);
      const plan = live.state === 'paid' ? planForSubscription(live.sub) : null;
      if (plan?.plan === 'pro' && Date.parse(plan.expires || '') > Date.now()) {
        // the webhook's own write, under an id of our own; dated now, so a
        // late delivery of an older event cannot undo it
        const now = new Date().toISOString();
        const outcome = await applyStripeEvent({
          id: `sync_${subscription}_${Date.now()}`,
          type: 'checkout.sync',
          userId: user.id,
          patch: { plan: 'pro', plan_expires: plan.expires },
          outcome: 'applied',
          eventAt: now,
        });
        if (outcome === 'applied') return res.status(200).json({ url: `${origin}/account`, synced: true });
      }
      if (live.state) {
        const session = await stripePost('/v1/billing_portal/sessions', { customer, return_url: `${origin}/account` });
        return res.status(200).json({ url: session.url, portal: true });
      }
    }
    const meta = req.query.mc === '1' && metaConfigured() ? browserContext(req, req.query) : null;
    const metaMeta = meta
      ? Object.fromEntries(
          Object.entries({ meta_consent: '1', meta_ip: meta.ip, meta_ua: meta.ua, meta_fbp: meta.fbp, meta_fbc: meta.fbc, meta_url: meta.url })
            .filter(([, v]) => v)
            .map(([k, v]) => [k, String(v).slice(0, 500)]) // Stripe caps metadata values at 500 chars
        )
      : {};
    const initiate = meta && cleanEventId(req.query.eid)
      ? sendMetaEvent({
          name: 'InitiateCheckout',
          id: cleanEventId(req.query.eid),
          email: user.email,
          externalId: user.id,
          country,
          ...meta,
          custom: { currency: catalog.currency, value: Number(catalog[cycle]) || undefined, content_ids: [`pro_${cycle}`], content_type: 'product' },
        })
      : null;
    const session = await stripePost('/v1/checkout/sessions', {
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      client_reference_id: user.id,
      ...(customer ? { customer } : { customer_email: user.email }),
      subscription_data: { metadata: { user_id: user.id, country, currency: catalog.currency } },
      metadata: { user_id: user.id, ...metaMeta },
      allow_promotion_codes: true,
      success_url: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/checkout/cancel`,
    });
    if (initiate) await initiate; // bounded by its own timeout, never throws
    res.status(200).json({ url: session.url });
  } catch (err) {
    res.status(502).json({ error: String(err.message || err) });
  }
}
