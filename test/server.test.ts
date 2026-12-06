import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any }).listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

let cookie = '';
const call = async (path: string, body?: unknown, method?: string) => {
  const res = await fetch(base + path, { method: method ?? (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return res;
};
const events = async (res: Response) => (await res.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));

test('end to end: sign up, chat across two providers, compare, usage', async () => {
  assert.equal((await call('/api/me')).status, 401);
  assert.equal((await call('/api/auth/signup', { email: 'a@b.co', password: 'short' })).status, 400);
  assert.equal((await call('/api/auth/signup', { email: 'ada@example.com', password: 'password123' })).status, 201);

  const first = await events(await call('/api/chat', { model: 'auto', message: 'Write a SQL query for top customers' }));
  const convId = first[0].id;
  assert.equal(first.at(-1).type, 'done');

  // Same thread, different provider: history goes along.
  const second = await events(await call('/api/chat', { conversationId: convId, model: 'gemini-3.8-flash', message: 'Now explain it simply' }));
  assert.ok(second.filter((e) => e.type === 'text').map((e) => e.text).join('').includes('3 messages'));

  const conv = await (await call(`/api/conversations/${convId}`)).json();
  assert.equal(conv.messages.length, 4);
  assert.equal(conv.messages[3].model, 'gemini-3.8-flash');

  const cmp = await events(await call('/api/compare', { message: 'hello', models: ['claude-haiku-5-5', 'mistral-large-latest', 'deepseek-chat'] }));
  assert.deepEqual(new Set(cmp.filter((e) => e.type === 'done').map((e) => e.lane)), new Set([0, 1, 2]));

  // Retry the latest answer on another model: it replaces the old answer.
  const retried = await events(await call('/api/chat', { conversationId: convId, model: 'claude-haiku-5-5', retry: true }));
  assert.equal(retried.at(-1).type, 'done');
  const after = await (await call(`/api/conversations/${convId}`)).json();
  assert.equal(after.messages.length, 4);
  assert.equal(after.messages[3].model, 'claude-haiku-5-5');
  assert.equal(after.messages[2].content, 'Now explain it simply');
  assert.equal((await call('/api/chat', { model: 'auto', retry: true })).status, 400);

  const usage = await (await call('/api/usage')).json();
  assert.equal(usage.byModel.reduce((n: number, r: any) => n + r.requests, 0), 6);
  assert.ok(usage.credits < usage.allowance);

  // Dev checkout upgrades instantly and unlocks Opus.
  assert.equal((await call('/api/billing/checkout', { plan: 'pro' })).status, 200);
  const opus = await events(await call('/api/chat', { model: 'claude-opus-5-5', message: 'hi' }));
  assert.equal(opus.at(-1).type, 'done');
});

test('cannot read another user\'s conversation or post cross-site', async () => {
  const mine = cookie;
  cookie = '';
  await call('/api/auth/signup', { email: 'eve@example.com', password: 'password123' });
  assert.equal((await call('/api/conversations/1')).status, 404);
  const res = await fetch(base + '/api/chat', { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"message":"x"}' });
  assert.equal(res.status, 403);
  cookie = mine;
});
