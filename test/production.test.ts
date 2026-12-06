import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { checkConfig } from '../src/config.ts';
import { backup } from '../src/backup.ts';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

const tmp = (name: string) => join(tmpdir(), `switchboard-${name}-${process.pid}-${Date.now()}.db`);
const cleanup = (path: string) => { for (const p of [path, `${path}-wal`, `${path}-shm`]) rmSync(p, { force: true }); };

test('the config check only bites in production, and names what is missing', () => {
  assert.deepEqual(checkConfig({ NODE_ENV: 'development' }), { errors: [], warnings: [] });

  const bare = checkConfig({ NODE_ENV: 'production' });
  assert.equal(bare.errors.length, 4); // no provider key, demo mode, no PUBLIC_URL, no email
  assert.ok(bare.warnings.some((w) => /Stripe is not configured/.test(w)));

  const good = {
    NODE_ENV: 'production', DEMO_MODE: '0', ANTHROPIC_API_KEY: 'k', PUBLIC_URL: 'https://sb.app', RESEND_API_KEY: 'r', EMAIL_FROM: 'hi@sb.app',
    STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'w', STRIPE_PRICE_PRO: 'p', STRIPE_PRICE_MAX: 'm', ADMIN_EMAILS: 'a@sb.app', TRUST_PROXY: '1',
  };
  assert.deepEqual(checkConfig(good), { errors: [], warnings: [] });
  assert.match(checkConfig({ ...good, PUBLIC_URL: 'http://sb.app' }).errors[0], /https/);
  assert.match(checkConfig({ ...good, STRIPE_PRICE_MAX: '' }).errors[0], /half configured.*STRIPE_PRICE_MAX/);
  assert.match(checkConfig({ ...good, STRIPE_SECRET_KEY: 'sk_test_x' }).warnings[0], /test key/);
});

test('healthz answers without a session', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any, mail: async () => {} }).listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as any).port}/healthz`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  } finally { server.close(); }
});

test('backup writes a consistent, readable copy and never overwrites', () => {
  const source = tmp('live'), target = tmp('copy');
  const db = openDb(source);
  db.prepare("INSERT INTO users (email, pass, credits, period_start, created) VALUES ('b@example.com', 'x:y', 5, 0, 0)").run();
  try {
    backup(source, target); // while the source is still open, as in production
    const copy = new DatabaseSync(target, { readOnly: true });
    assert.equal((copy.prepare('SELECT email FROM users').get() as any).email, 'b@example.com');
    copy.close();
    assert.throws(() => backup(source, target), /already exists/);
  } finally { db.close(); cleanup(source); cleanup(target); }
});

test('the server refuses to start half-configured in production', async () => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', DATABASE_PATH: ':memory:' },
  });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(err, /Config error: No model provider key/);
  assert.match(err, /Not starting/);
});

test('on SIGTERM an answer that is streaming finishes, then the process exits', async () => {
  const dbPath = tmp('shutdown');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { PATH: process.env.PATH, PORT: String(port), DATABASE_PATH: dbPath, DEMO_MODE: '1' },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d) => { if (String(d).includes('Switchboard on')) resolve(); });
      child.on('exit', () => reject(new Error('server exited early')));
    });
    const base = `http://127.0.0.1:${port}`;
    const signup = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'g@example.com', password: 'password123' }) });
    const cookie = signup.headers.get('set-cookie')!.split(';')[0];
    const chat = await fetch(base + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ model: 'claude-haiku-5-5', message: 'tell me something long' }) });
    const reader = chat.body!.getReader();
    await reader.read(); // the stream has started
    const exited = new Promise((r) => child.on('exit', r));
    child.kill('SIGTERM');
    let text = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value);
    assert.match(text, /"type":"done"/); // the answer was not cut off
    assert.equal(await exited, 0);
  } finally { child.kill('SIGKILL'); cleanup(dbPath); }
});
