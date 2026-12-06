import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { setPlan, getUser } from '../src/auth.ts';
import type { Mail } from '../src/mail.ts';

function harness() {
  const db = openDb(':memory:');
  const sent: Mail[] = [];
  const server = createApp({ db, env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async (m) => { sent.push(m); } }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.1.0.${++n}`;
    return async (path: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const tokenIn = (m: Mail) => m.text.match(/\?verify=([\w-]+)/)![1];
  return { db, sent, server, client, settle, tokenIn };
}

test('new accounts start small and verifying tops them up to the full free allowance, once', async () => {
  const { db, sent, server, client, settle, tokenIn } = harness();
  try {
    const me = client();
    const signup = await (await me('/api/auth/signup', { email: 'new@example.com', password: 'password123' })).json();
    assert.equal(signup.verified, false);
    assert.equal(signup.credits, 200);
    assert.equal(signup.allowance, 200);
    await settle();
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /Verify/);

    // Resending replaces the link.
    await me('/api/me/verify-email', {}); await settle();
    assert.equal((await client()('/api/auth/verify', { token: tokenIn(sent[0]) })).status, 400);

    // Spend a little first: the top-up adds to what is left, it doesn't reset it.
    db.prepare('UPDATE users SET credits = 150').run();
    const r = await (await client()('/api/auth/verify', { token: tokenIn(sent[1]) })).json(); // works signed out too
    assert.deepEqual(r, { ok: true, credits: 1950, allowance: 2000 });
    const after = await (await me('/api/me')).json();
    assert.equal(after.verified, true);
    assert.equal(after.allowance, 2000);

    assert.equal((await client()('/api/auth/verify', { token: tokenIn(sent[1]) })).status, 400); // one use
    assert.deepEqual(await (await me('/api/me/verify-email', {})).json(), { ok: true, verified: true });
  } finally { server.close(); }
});

test('a password reset counts as verifying, and paid plans get their full credits either way', async () => {
  const { db, sent, server, client, settle } = harness();
  try {
    await client()('/api/auth/signup', { email: 'r@example.com', password: 'password123' });
    await client()('/api/auth/forgot', { email: 'r@example.com' }); await settle();
    const token = sent.find((m) => /Reset/.test(m.subject))!.text.match(/\?reset=([\w-]+)/)![1];
    const me = await (await client()('/api/auth/reset', { token, password: 'newpassword1' })).json();
    assert.equal(me.verified, true);
    assert.equal(me.credits, 2000);

    const p = client();
    const { id } = await (await p('/api/auth/signup', { email: 'payer@example.com', password: 'password123' })).json();
    setPlan(db, id, 'pro');
    assert.equal(getUser(db, id)!.credits, 15_000);
  } finally { server.close(); }
});

test('accounts from before verification existed are treated as verified', () => {
  const path = join(tmpdir(), `switchboard-legacy-${process.pid}-${Date.now()}.db`);
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free',
    credits INTEGER NOT NULL, period_start INTEGER NOT NULL, stripe_customer TEXT, created INTEGER NOT NULL)`);
  old.prepare("INSERT INTO users (email, pass, credits, period_start, created) VALUES ('old@example.com', 'x:y', 1234, ?, ?)").run(Date.now(), Date.now());
  old.close();
  const db = openDb(path);
  const u = getUser(db, 1)!;
  assert.equal(u.verified, true);
  assert.equal(u.credits, 1234);
  db.close(); rmSync(path, { force: true });
});
