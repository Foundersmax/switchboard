import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/gateway.ts';
import { setPlan, getUser } from '../src/auth.ts';
import { setup, failing, collect } from './helpers.ts';
import type { Provider } from '../src/types.ts';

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
  const events = await collect(run(ctx, { user, model: 'gemini-3.8-flash', messages: msgs }));
  assert.equal((events.at(-1) as any).code, 'credits');
});

test('long prompts are billed at the provider\'s long-context rate', async () => {
  const { costUsd } = await import('../src/billing.ts');
  const grok = (await import('./helpers.ts')).catalog.find((m) => m.id === 'grok-4.7')!;
  assert.equal(costUsd(grok, 100_000, 1_000_000), 0.2 + 6);   // standard: $2 in, $6 out
  assert.equal(costUsd(grok, 300_000, 1_000_000), 1.2 + 12);  // whole request at $4 / $12
});

test('when the balance cannot cover the chosen model, the cheapest model that fits is offered', async () => {
  const { ctx, user, db } = setup();
  setPlan(db, user.id, 'pro');
  db.prepare('UPDATE users SET credits = 5 WHERE id = ?').run(user.id);
  // ~10K tokens: 46 credits on Opus and 8 or more on every backup close to it in quality, but 2 on Haiku.
  const long = [{ role: 'user' as const, content: 'x'.repeat(40_000) }];
  const err = (await collect(run(ctx, { user: getUser(db, user.id)!, model: 'claude-opus-5-5', messages: long }))).at(-1) as any;
  assert.equal(err.code, 'credits');
  assert.deepEqual(err.suggest, { model: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' });

  db.prepare('UPDATE users SET credits = 0 WHERE id = ?').run(user.id);
  const empty = (await collect(run(ctx, { user: getUser(db, user.id)!, model: 'claude-opus-5-5', messages: long }))).at(-1) as any;
  assert.equal(empty.suggest, undefined); // nothing fits an empty balance
});

test('a model above the plan names the plan it needs', async () => {
  const { ctx, user } = setup();
  const err = (await collect(run(ctx, { user, model: 'claude-opus-5-5', messages: msgs }))).at(-1) as any;
  assert.equal(err.code, 'upgrade');
  assert.equal(err.plan, 'pro');
});

// A provider that never answers, or stops answering, must not hang the request.
const stalling = (id: string, first: string[] = [], seen: { aborted?: boolean } = {}): Provider => ({
  id,
  async *stream(req) {
    for (const t of first) yield { type: 'text', text: t };
    await new Promise<void>((done) => req.signal?.addEventListener('abort', () => { seen.aborted = true; done(); }));
    throw new Error('aborted');
  },
});

test('a provider that never responds is abandoned for a backup', async () => {
  const seen: { aborted?: boolean } = {};
  const { ctx, user } = setup([stalling('anthropic', [], seen)]);
  ctx.timeouts = { first: 50, idle: 50 };
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: msgs }));
  const fo = events.find((e) => e.type === 'failover') as any;
  assert.match(fo.error, /timed out/);
  assert.equal(events.at(-1)!.type, 'done');
  assert.equal(seen.aborted, true);
});

test('an answer that stalls partway is kept, billed and flagged', async () => {
  const { ctx, user } = setup([stalling('anthropic', ['Half an ', 'answer'])]);
  ctx.timeouts = { first: 50, idle: 50 };
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: msgs }));
  const done = events.at(-1) as any;
  assert.equal(done.type, 'done');
  assert.equal(done.text, 'Half an answer');
  assert.match(done.cutOff, /stopped partway: timed out/);
  assert.ok(done.credits >= 1);
});

test('a thread too long for the chosen model is trimmed to fit, and the user is told', async () => {
  const seen: number[] = [];
  const spy: Provider = { id: 'deepseek', async *stream(req) { seen.push(req.messages.length); yield { type: 'text', text: 'ok' }; } };
  const { ctx, user } = setup([spy]);
  const chunk = 'word '.repeat(40_000); // ~50k tokens a turn: 8 turns overflow a 128k window
  const long = Array.from({ length: 8 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: chunk }));
  const events = await collect(run(ctx, { user, model: 'deepseek-chat', messages: [...long, { role: 'user', content: 'sum it up' }] }));
  const f = events.find((e) => e.type === 'fit') as any;
  assert.ok(f.dropped > 0);
  assert.equal(seen[0], 9 - f.dropped);
  assert.equal(events.at(-1)!.type, 'done');
});

test('a new image sent to a model without vision goes to one that can see it', async () => {
  const { ctx, user } = setup();
  const events = await collect(run(ctx, { user, model: 'deepseek-chat', messages: [{ role: 'user', content: 'what is this?', images: [{ mediaType: 'image/png', data: 'AAAA' }] }] }));
  const r = events.find((e) => e.type === 'route') as any;
  assert.notEqual(r.model, 'deepseek-chat');
  assert.equal(r.reason, "DeepSeek can't see images");
});
