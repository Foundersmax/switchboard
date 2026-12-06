import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costUsd } from '../src/billing.ts';
import { anthropicUsage, anthropicProvider } from '../src/providers/anthropic.ts';
import { openaiUsage } from '../src/providers/openai.ts';
import { geminiUsage } from '../src/providers/google.ts';
import { run } from '../src/gateway.ts';
import { catalog, setup, collect } from './helpers.ts';

const model = (id: string) => catalog.find((m) => m.id === id)!;
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('cached tokens bill at each model\'s cache rates', () => {
  near(costUsd(model('claude-opus-5-5'), 0, 0, 1_000_000, 0), 0.2);     // read: 0.05x
  near(costUsd(model('claude-opus-5-5'), 0, 0, 0, 1_000_000), 5);       // write, 1.25x
  near(costUsd(model('gpt-6.2-sol'), 0, 0, 100_000), 0.01);
  near(costUsd(model('gemini-3.8-flash'), 0, 0, 1_000_000), 0.75);      // no known cache rate: full price
});

test('cached tokens count toward long-context thresholds, at long-context cache rates', () => {
  // 50K fresh + 250K cached passes Grok's 200K threshold: whole request at long rates.
  near(costUsd(model('grok-4.7'), 50_000, 0, 250_000), 50_000 * 4 / 1e6 + 250_000 * 1 / 1e6);
  // GPT-6.2 Sol has no long cache rate: the standard one scales with the tier (0.1 x 2).
  near(costUsd(model('gpt-6.2-sol'), 0, 0, 300_000), 300_000 * 0.2 / 1e6);
});

test('each provider\'s usage report becomes uncached input + cache reads/writes', () => {
  assert.deepEqual(anthropicUsage({ input_tokens: 40, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 }, 120),
    { input: 40, output: 120, cacheRead: 9000, cacheWrite: 300 });
  assert.deepEqual(openaiUsage({ prompt_tokens: 10_000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 9_600 } }),
    { input: 400, output: 50, cacheRead: 9_600 });
  assert.deepEqual(openaiUsage({ prompt_tokens: 1000, completion_tokens: 5, prompt_cache_hit_tokens: 800 }), // DeepSeek
    { input: 200, output: 5, cacheRead: 800 });
  assert.deepEqual(openaiUsage({ prompt_tokens: 70, completion_tokens: 5 }), { input: 70, output: 5, cacheRead: 0 });
  assert.deepEqual(geminiUsage({ promptTokenCount: 5000, cachedContentTokenCount: 4096, candidatesTokenCount: 80, thoughtsTokenCount: 200 }),
    { input: 904, output: 280, cacheRead: 4096 });
});

test('Claude requests turn on automatic prompt caching', async () => {
  let body: any;
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => { body = JSON.parse(init.body); throw new Error('captured'); }) as any;
  try { for await (const _ of anthropicProvider('test-key').stream({ model: model('claude-sonnet-5-5'), messages: [{ role: 'user', content: 'hi' }], maxTokens: 50 })); } catch {}
  finally { globalThis.fetch = orig; }
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
});

test('cache reads are recorded and cut the bill on follow-ups', async () => {
  const { ctx, user, db } = setup();
  const history = Array.from({ length: 20 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: 'x'.repeat(4000) }));
  const events = await collect(run(ctx, { user, model: 'claude-haiku-5-5', messages: [...history, { role: 'user', content: 'and?' }] }));
  const done = events.at(-1) as any;
  assert.equal(done.cacheRead, 20_000); // demo provider: earlier turns come from cache
  const row = db.prepare('SELECT cache_read_tokens FROM usage WHERE user_id = ?').get(user.id) as any;
  assert.equal(row.cache_read_tokens, 20_000);
});

test('usage report totals cached tokens and what caching saved', async () => {
  const { createApp } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    let cookie = '';
    const post = async (path: string, body: unknown) => {
      const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
    await post('/api/auth/signup', { email: 'cache@example.com', password: 'password123' });
    const first = await (await post('/api/chat', { model: 'claude-haiku-5-5', message: 'y'.repeat(400_000) })).text();
    const convId = JSON.parse(first.split('\n\n')[0].slice(6)).id;
    await (await post('/api/chat', { conversationId: convId, model: 'claude-haiku-5-5', message: 'summarise' })).text();
    const usage = await (await fetch(base + '/api/usage', { headers: { cookie } })).json();
    assert.ok(usage.byModel[0].cached >= 100_000);
    assert.ok(usage.cacheSavedCredits >= 9, String(usage.cacheSavedCredits)); // 100K x ($0.10 - $0.01) per 1M = $0.009
  } finally { server.close(); }
});
