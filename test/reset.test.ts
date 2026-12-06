import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { mailer, type Mail } from '../src/mail.ts';

test('password reset: same reply for unknown emails, one-time link, ends old sessions', async () => {
  const db = openDb(':memory:');
  const sent: Mail[] = [];
  const server = createApp({ db, env: { DEMO_MODE: '1', PUBLIC_URL: 'https://sb.test', TRUST_PROXY: '1' } as any, mail: async (m) => { if (/Reset/.test(m.subject)) sent.push(m); } }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let clients = 0;
  const client = () => {
    let cookie = '';
    const ip = `10.0.0.${++clients}`; // each client is its own visitor for the sign-in rate limit
    return async (path: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const tokenFrom = (m: Mail) => m.text.match(/\?reset=([\w-]+)/)![1];
  try {
    const old = client();
    await old('/api/auth/signup', { email: 'forgetful@example.com', password: 'password123' });

    const unknown = await (await client()('/api/auth/forgot', { email: 'nobody@example.com' })).json();
    const known = await (await client()('/api/auth/forgot', { email: ' Forgetful@Example.com ' })).json();
    assert.deepEqual(unknown, known);
    await new Promise((r) => setTimeout(r, 20)); // mail goes out after the reply
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'forgetful@example.com');
    assert.match(sent[0].text, /https:\/\/sb\.test\/\?reset=/);

    // Asking again replaces the first link.
    const first = tokenFrom(sent[0]);
    await client()('/api/auth/forgot', { email: 'forgetful@example.com' });
    await new Promise((r) => setTimeout(r, 20));
    const second = tokenFrom(sent[1]);
    assert.equal((await client()('/api/auth/reset', { token: first, password: 'brandnew123' })).status, 400);
    assert.ok(!db.prepare('SELECT 1 FROM password_resets WHERE token_hash = ?').get(second), 'stores only a hash');

    const browser = client();
    assert.equal((await browser('/api/auth/reset', { token: second, password: 'short' })).status, 400);
    const ok = await browser('/api/auth/reset', { token: second, password: 'brandnew123' });
    assert.equal(ok.status, 200);
    assert.equal((await browser('/api/me')).status, 200); // signed in by the reset
    assert.equal((await old('/api/me')).status, 401); // other sessions ended
    assert.equal((await client()('/api/auth/reset', { token: second, password: 'another123' })).status, 400); // one use
    assert.equal((await client()('/api/auth/login', { email: 'forgetful@example.com', password: 'brandnew123' })).status, 200);

    // Expired links are refused.
    await client()('/api/auth/forgot', { email: 'forgetful@example.com' });
    await new Promise((r) => setTimeout(r, 20));
    db.prepare('UPDATE password_resets SET expires = 0').run();
    const expired = await client()('/api/auth/reset', { token: tokenFrom(sent[2]), password: 'another123' });
    assert.match((await expired.json()).error, /expired/);
  } finally { server.close(); }
});

test('mailer sends through Resend when configured and refuses to fake it in production', async () => {
  const realFetch = globalThis.fetch;
  let req: any;
  globalThis.fetch = (async (url: any, init: any) => { req = { url, init }; return new Response('{}', { status: 200 }); }) as any;
  try {
    await mailer({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'Switchboard <hi@sb.test>' })({ to: 'a@b.co', subject: 'S', text: 'T' });
    assert.equal(req.url, 'https://api.resend.com/emails');
    assert.equal(req.init.headers.authorization, 'Bearer re_x');
    assert.deepEqual(JSON.parse(req.init.body), { from: 'Switchboard <hi@sb.test>', to: ['a@b.co'], subject: 'S', text: 'T' });
  } finally { globalThis.fetch = realFetch; }
  await assert.rejects(mailer({ NODE_ENV: 'production' })({ to: 'a@b.co', subject: 'S', text: 'T' }), /not configured/);
});
