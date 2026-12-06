import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWebhook, planChange } from '../src/stripe.ts';

const secret = 'whsec_test';
const sign = (payload: string, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;

test('accepts a correctly signed event and maps it to a plan', () => {
  const payload = JSON.stringify({ type: 'checkout.session.completed', data: { object: { client_reference_id: '7', metadata: { plan: 'pro' }, customer: 'cus_1' } } });
  const ev = verifyWebhook(payload, sign(payload), secret);
  assert.deepEqual(planChange(ev), { userId: 7, plan: 'pro', customer: 'cus_1' });
});

test('rejects tampered, unsigned and stale events', () => {
  const payload = '{"type":"x"}';
  assert.throws(() => verifyWebhook(payload + ' ', sign(payload), secret), /signature/);
  assert.throws(() => verifyWebhook(payload, undefined, secret), /Missing/);
  assert.throws(() => verifyWebhook(payload, sign(payload, 1000), secret), /Stale/);
});

test('cancelled subscriptions drop to free', () => {
  assert.deepEqual(planChange({ type: 'customer.subscription.deleted', data: { object: { metadata: { user_id: '3' } } } }), { userId: 3, plan: 'free' });
});

test('subscription updates map the price to a plan, and lapsed subscriptions to free', () => {
  const prices = { pro: 'price_pro', max: 'price_max' };
  const sub = (status: string, price: string) => ({ type: 'customer.subscription.updated', data: { object: { status, customer: 'cus_9', metadata: { user_id: '4' }, items: { data: [{ price: { id: price } }] } } } });
  assert.deepEqual(planChange(sub('active', 'price_max'), prices), { userId: 4, plan: 'max', customer: 'cus_9' });
  assert.deepEqual(planChange(sub('past_due', 'price_pro'), prices), { userId: 4, plan: 'pro', customer: 'cus_9' }); // grace while Stripe retries the card
  assert.deepEqual(planChange(sub('unpaid', 'price_max'), prices), { userId: 4, plan: 'free' });
  assert.equal(planChange(sub('active', 'price_unknown'), prices), null);
  assert.equal(planChange({ type: 'customer.subscription.updated', data: { object: { status: 'active' } } }, prices), null);
});

test('webhooks only reset credits on a real plan change, and subscribers switch plans in the portal', async () => {
  const { createApp } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const db = openDb(':memory:');
  const env = { DEMO_MODE: '1', STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: secret, STRIPE_PRICE_PRO: 'price_pro', STRIPE_PRICE_MAX: 'price_max' };
  const server = createApp({ db, env: env as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const realFetch = globalThis.fetch;
  const stripe: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).startsWith('https://api.stripe.com/')) return realFetch(url, init);
    stripe.push({ url: String(url), body: String(init.body ?? '') });
    return new Response(JSON.stringify({ url: String(url).includes('billing_portal') ? 'https://billing.stripe.test/p' : 'https://checkout.stripe.test/c' }), { status: 200 });
  }) as any;
  let cookie = '';
  const call = async (path: string, body?: unknown) => {
    const r = await realFetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body ?? {}) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
  };
  const hook = (event: unknown) => { const p = JSON.stringify(event); return realFetch(base + '/api/billing/webhook', { method: 'POST', headers: { 'stripe-signature': sign(p) }, body: p }); };
  const user = () => ({ ...(db.prepare('SELECT plan, credits, stripe_customer FROM users WHERE id = 1').get() as any) });
  try {
    await call('/api/auth/signup', { email: 'sub@example.com', password: 'password123' });
    assert.equal((await call('/api/billing/portal')).status, 400); // nothing to manage yet

    assert.equal((await (await call('/api/billing/checkout', { plan: 'pro' })).json()).url, 'https://checkout.stripe.test/c');
    assert.match(stripe[0].body, /customer_email=sub%40example\.com/);
    await hook({ type: 'checkout.session.completed', data: { object: { client_reference_id: '1', metadata: { plan: 'pro' }, customer: 'cus_1' } } });
    assert.deepEqual(user(), { plan: 'pro', credits: 15_000, stripe_customer: 'cus_1' });

    // Spend some, then Stripe sends an update that isn't a plan change: no refill.
    db.prepare('UPDATE users SET credits = 9000').run();
    const update = (status: string, price: string) => hook({ type: 'customer.subscription.updated', data: { object: { status, customer: 'cus_1', metadata: { user_id: '1' }, items: { data: [{ price: { id: price } }] } } } });
    await update('active', 'price_pro');
    assert.equal(user().credits, 9000);

    // Upgrading while subscribed goes to the portal, not a second checkout.
    assert.equal((await (await call('/api/billing/checkout', { plan: 'max' })).json()).url, 'https://billing.stripe.test/p');
    assert.match(stripe.at(-1)!.url, /billing_portal\/sessions$/);
    assert.match(stripe.at(-1)!.body, /customer=cus_1/);
    await update('active', 'price_max');
    assert.equal(user().plan, 'max');
    assert.equal(user().credits, 50_000);

    assert.equal((await (await call('/api/billing/portal')).json()).url, 'https://billing.stripe.test/p');
    assert.equal((await (await realFetch(base + '/api/me', { headers: { cookie } })).json()).billing, true);

    await hook({ type: 'customer.subscription.deleted', data: { object: { metadata: { user_id: '1' } } } });
    assert.equal(user().plan, 'free');
    // Coming back later reuses their Stripe customer.
    await call('/api/billing/checkout', { plan: 'pro' });
    assert.match(stripe.at(-1)!.body, /customer=cus_1/);
    assert.doesNotMatch(stripe.at(-1)!.body, /customer_email/);
  } finally { globalThis.fetch = realFetch; server.close(); }
});
