import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Tier } from './types.ts';
import { PLANS } from './billing.ts';

// Stripe without the SDK: a few form-encoded calls and a signature check are all we need.

export function verifyWebhook(payload: string, header: string | undefined, secret: string, toleranceSec = 300): any {
  if (!header) throw new Error('Missing Stripe-Signature header');
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=') as [string, string]));
  const t = Number(parts.t);
  const expected = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  const ok = sigs.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
  if (!ok) throw new Error('Bad Stripe signature');
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) throw new Error('Stale Stripe event');
  return JSON.parse(payload);
}

export async function createCheckout(opts: { secretKey: string; priceId: string; userId: number; email: string; plan: Tier; baseUrl: string; customer?: string | null }) {
  const body = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': opts.priceId,
    'line_items[0][quantity]': '1',
    // A returning customer keeps their Stripe record (and saved card); a new one is created from the email.
    ...(opts.customer ? { customer: opts.customer } : { customer_email: opts.email }),
    client_reference_id: String(opts.userId),
    'metadata[plan]': opts.plan,
    'subscription_data[metadata][user_id]': String(opts.userId),
    'subscription_data[metadata][plan]': opts.plan,
    success_url: `${opts.baseUrl}/?upgraded=${opts.plan}`,
    cancel_url: `${opts.baseUrl}/`,
  });
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${opts.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json: any = await res.json();
  if (!res.ok) throw new Error(json.error?.message ?? 'Stripe checkout failed');
  return json.url as string;
}

/** A Stripe-hosted page where the customer changes plan, updates their card, sees invoices or cancels. */
export async function createPortal(opts: { secretKey: string; customer: string; returnUrl: string }) {
  const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${opts.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ customer: opts.customer, return_url: opts.returnUrl }),
  });
  const json: any = await res.json();
  if (!res.ok) throw new Error(json.error?.message ?? 'Stripe billing portal failed');
  return json.url as string;
}

/** Maps a verified Stripe event to a plan change, or null if it doesn't concern plans. */
export function planChange(event: any, prices: Partial<Record<Tier, string>> = {}): { userId: number; plan: Tier; customer?: string } | null {
  const o = event.data?.object ?? {};
  // Plan switches and lapses made in the billing portal. Cancelling at period end stays active until it ends.
  if (event.type === 'customer.subscription.updated') {
    const userId = Number(o.metadata?.user_id);
    if (!userId) return null;
    if (!['active', 'trialing', 'past_due'].includes(o.status)) return { userId, plan: 'free' };
    const price = o.items?.data?.[0]?.price?.id;
    const plan = (Object.entries(prices).find(([, id]) => id && id === price)?.[0] as Tier | undefined);
    return plan ? { userId, plan, customer: o.customer } : null;
  }
  if (event.type === 'checkout.session.completed') {
    const plan = o.metadata?.plan;
    if (plan in PLANS) return { userId: Number(o.client_reference_id), plan, customer: o.customer };
  }
  if (event.type === 'customer.subscription.deleted') {
    return { userId: Number(o.metadata?.user_id), plan: 'free' };
  }
  return null;
}

/** Deletes a Stripe customer, which cancels their subscriptions at once. */
export async function deleteCustomer(secretKey: string, customer: string) {
  const res = await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(customer)}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${secretKey}` },
  });
  if (!res.ok && res.status !== 404) throw new Error(((await res.json().catch(() => ({}))) as any).error?.message ?? 'Stripe could not cancel the subscription');
}
