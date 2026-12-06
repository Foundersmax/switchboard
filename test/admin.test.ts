import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { isAdmin } from '../src/admin.ts';

test('isAdmin matches a comma list, ignoring case and spaces', () => {
  assert.equal(isAdmin('Boss@Example.com', ' ops@example.com, boss@example.com '), true);
  assert.equal(isAdmin('someone@example.com', 'boss@example.com'), false);
  assert.equal(isAdmin('boss@example.com', undefined), false);
  assert.equal(isAdmin('', ','), false);
});

test('admin stats: hidden from everyone else, and revenue, cost and margin add up', async () => {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1', TRUST_PROXY: '1', ADMIN_EMAILS: 'boss@example.com' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.2.0.${++n}`;
    return async (path: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  try {
    assert.equal((await client()('/api/admin/stats')).status, 401);
    const boss = client(), user = client();
    assert.equal((await (await boss('/api/auth/signup', { email: 'boss@example.com', password: 'password123' })).json()).admin, true);
    assert.equal((await (await user('/api/auth/signup', { email: 'user@example.com', password: 'password123' })).json()).admin, undefined);
    assert.equal((await user('/api/admin/stats')).status, 404);

    await (await user('/api/chat', { model: 'claude-haiku-5-5', message: 'hello' })).text();
    db.prepare("UPDATE users SET plan = 'pro' WHERE email = 'user@example.com'").run();
    // An old usage row outside the 30-day window must not count.
    db.prepare("INSERT INTO usage (user_id, model, provider, input_tokens, output_tokens, cost_usd, credits, created) VALUES (2, 'claude-haiku-5-5', 'anthropic', 1, 1, 99, 99000, 0)").run();

    const s = await (await boss('/api/admin/stats')).json();
    const cost = (db.prepare('SELECT cost_usd FROM usage WHERE created > 0').get() as any).cost_usd;
    assert.equal(s.users.total, 2);
    assert.deepEqual(s.users.plans, { free: 1, pro: 1, max: 0 });
    assert.equal(s.revenue.mrr, 20);
    assert.equal(s.revenue.requests30, 1);
    assert.equal(s.revenue.cost30, cost);
    assert.equal(s.revenue.margin30, 20 - cost);
    assert.equal(s.providers[0].provider, 'anthropic');
    assert.equal(s.models[0].label, 'Claude Haiku 5.5');
    assert.deepEqual(s.topUsers.map((u: any) => [u.email, u.revenue]), [['user@example.com', 20]]);
    assert.equal(s.days.length, 14);
    assert.equal(s.days.at(-1).signups, 2);
    assert.equal(s.days.at(-1).requests, 1);

    const page = await client()('/admin');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /admin\.js/);
  } finally { server.close(); }
});
