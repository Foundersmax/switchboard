import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

function harness() {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = () => {
    let cookie = '';
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return r;
    };
  };
  return { db, server, client };
}

test('changing the password needs the current one and signs out other devices', async () => {
  const { server, client } = harness();
  try {
    const laptop = client(), phone = client();
    await laptop('/api/auth/signup', { email: 'pw@example.com', password: 'password123' });
    await phone('/api/auth/login', { email: 'pw@example.com', password: 'password123' });
    assert.equal((await laptop('/api/me/password', { current: 'wrong-one', next: 'newpassword1' })).status, 400);
    assert.equal((await laptop('/api/me/password', { current: 'password123', next: 'short' })).status, 400);
    assert.equal((await laptop('/api/me/password', { current: 'password123', next: 'newpassword1' })).status, 200);
    assert.equal((await laptop('/api/me')).status, 200);
    assert.equal((await phone('/api/me')).status, 401);
    assert.equal((await client()('/api/auth/login', { email: 'pw@example.com', password: 'password123' })).status, 400);
    assert.equal((await client()('/api/auth/login', { email: 'pw@example.com', password: 'newpassword1' })).status, 200);
  } finally { server.close(); }
});

test('export holds the whole account; delete removes it and everything it owns', async () => {
  const { db, server, client } = harness();
  try {
    const me = client();
    await me('/api/auth/signup', { email: 'gone@example.com', password: 'password123' });
    await me('/api/me/instructions', { instructions: 'Be brief.' }, 'PUT');
    const first = await (await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Hello there', files: [{ name: 'n.txt', mediaType: 'text/plain', text: 'notes' }] })).text();
    const id = JSON.parse(first.split('\n\n')[0].slice(6)).id;
    const { url } = await (await me(`/api/conversations/${id}/share`, {})).json();

    const res = await me('/api/me/export');
    assert.match(res.headers.get('content-disposition')!, /attachment; filename="switchboard-export-/);
    const data = await res.json();
    assert.equal(data.account.email, 'gone@example.com');
    assert.equal(data.account.instructions, 'Be brief.');
    assert.equal(data.account.pass, undefined);
    assert.equal(data.conversations[0].shared, true);
    assert.equal(data.conversations[0].messages[0].files[0].text, 'notes');
    assert.equal(data.usage.length, 1);

    assert.equal((await me('/api/me', { password: 'nope-nope' }, 'DELETE')).status, 400);
    assert.equal((await me('/api/me', { password: 'password123' }, 'DELETE')).status, 200);
    assert.equal((await me('/api/me')).status, 401);
    assert.equal((await client()(`/api/shared/${url.split('/').pop()}`)).status, 404);
    for (const t of ['users', 'sessions', 'conversations', 'messages', 'usage', 'shares']) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n, 0, t);
    }
  } finally { server.close(); }
});

test('deleting a paid account cancels it in Stripe first, and keeps the account if that fails', async () => {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1', STRIPE_SECRET_KEY: 'sk_test_x' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const realFetch = globalThis.fetch;
  const stripeCalls: string[] = [];
  let stripeStatus = 500;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith('https://api.stripe.com/')) {
      stripeCalls.push(`${init.method} ${url}`);
      return new Response(JSON.stringify(stripeStatus === 200 ? { deleted: true } : { error: { message: 'Stripe is down' } }), { status: stripeStatus });
    }
    return realFetch(url, init);
  }) as any;
  try {
    let cookie = '';
    const call = async (path: string, body?: unknown, method = 'POST') => {
      const r = await realFetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
    await call('/api/auth/signup', { email: 'paid@example.com', password: 'password123' });
    db.prepare("UPDATE users SET plan = 'pro', stripe_customer = 'cus_123'").run();

    const failed = await call('/api/me', { password: 'password123' }, 'DELETE');
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /not deleted/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n, 1);

    stripeStatus = 200;
    assert.equal((await call('/api/me', { password: 'password123' }, 'DELETE')).status, 200);
    assert.deepEqual(stripeCalls, ['DELETE https://api.stripe.com/v1/customers/cus_123', 'DELETE https://api.stripe.com/v1/customers/cus_123']);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n, 0);
  } finally { globalThis.fetch = realFetch; server.close(); }
});
