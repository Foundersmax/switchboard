import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/gateway.ts';
import { setPlan, getUser } from '../src/auth.ts';
import { setup, failing, collect } from './helpers.ts';

const msgs = [{ role: 'user' as const, content: 'Write a function that reverses a string' }];

test('streams, meters and debits credits', async () => {
  const { ctx, user, db } = setup();
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: msgs }));
  const done = events.find((e) => e.type === 'done') as any;
  assert.ok(done.text.includes('Claude Haiku 5.5'));
  assert.ok(done.credits >= 1);
  assert.equal(getUser(db, user.id)!.credits, user.credits - done.credits);
  const row = db.prepare('SELECT * FROM usage WHERE user_id = ?').get(user.id) as any;
  assert.equal(row.model, 'claude-haiku-5-5');
});

test('fails over to another provider when the first is down', async () => {
  const { ctx, user } = setup([failing('anthropic')]);
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: msgs }));
  const fo = events.find((e) => e.type === 'failover') as any;
  assert.equal(fo.from, 'Claude Haiku 5.5');
  const done = events.find((e) => e.type === 'done') as any;
  assert.notEqual(done.model, 'claude-haiku-5-5');
});

test('client errors are not retried on another model', async () => {
  const { ctx, user } = setup([failing('anthropic', 400)]);
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: msgs }));
  assert.equal(events.some((e) => e.type === 'failover'), false);
  assert.equal((events.at(-1) as any).code, 'provider');
});

test('plan gates premium models; upgrading unlocks them', async () => {
  const { ctx, user, db } = setup();
  const [ev] = await collect(run(ctx, { user, model: 'claude-opus-5-5', messages: msgs }));
  assert.equal((ev as any).code, 'upgrade');
  setPlan(db, user.id, 'pro');
  const events = await collect(run(ctx, { user: getUser(db, user.id)!, model: 'claude-opus-5-5', messages: msgs }));
  assert.equal(events.at(-1)!.type, 'done');
});

test('auto only routes to models on the plan', async () => {
  const { ctx, user } = setup();
  const events = await collect(run(ctx, { user, model: 'auto', priority: 'best', messages: msgs }));
  const r = events.find((e) => e.type === 'route') as any;
  assert.equal(ctx.catalog.find((m) => m.id === r.model)!.tier, 'free');
});

test('an empty balance stops requests before they reach a provider', async () => {
  const { ctx, user, db } = setup();
  db.prepare('UPDATE users SET credits = 0 WHERE id = ?').run(user.id);
  const events = await collect(run(ctx, { user, model: 'gpt-6.2-astra', messages: msgs }));
  assert.equal((events.at(-1) as any).code, 'credits');
});
