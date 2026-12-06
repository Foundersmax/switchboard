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
