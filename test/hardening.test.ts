import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { sha256, userFromToken } from '../src/auth.ts';

test('every response carries the security headers, and production adds HSTS', async () => {
  for (const NODE_ENV of ['development', 'production']) {
    const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1', NODE_ENV } as any, mail: async () => {} }).listen(0);
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      for (const path of ['/', '/app.js', '/api/me', '/s/abc', '/nope']) {
        const r = await fetch(base + path);
        const csp = r.headers.get('content-security-policy')!;
        assert.match(csp, /script-src 'self'/, path);
        assert.match(csp, /frame-ancestors 'none'/, path);
        assert.equal(r.headers.get('x-frame-options'), 'DENY', path);
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
        assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
        assert.match(r.headers.get('permissions-policy') ?? '', /microphone=\(self\)/, path); // dictation; nobody else's frames
        assert.equal(!!r.headers.get('strict-transport-security'), NODE_ENV === 'production', path);
      }
    } finally { server.close(); }
  }
});

test('session tokens are stored only as hashes', async () => {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const r = await fetch(base + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'h@example.com', password: 'password123' }) });
    const token = r.headers.get('set-cookie')!.match(/sb=([^;]+)/)![1];
    const stored = (db.prepare('SELECT token FROM sessions').get() as any).token;
    assert.notEqual(stored, token);
    assert.equal(stored, sha256(token));
    assert.equal((await fetch(base + '/api/me', { headers: { cookie: `sb=${token}` } })).status, 200);
    assert.equal((await fetch(base + '/api/me', { headers: { cookie: `sb=${stored}` } })).status, 401); // a leaked hash is useless
  } finally { server.close(); }
});

test('upgrading hashes sessions that were stored in the clear, so nobody is signed out', () => {
  const path = join(tmpdir(), `switchboard-sessions-${process.pid}-${Date.now()}.db`);
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free',
      credits INTEGER NOT NULL, period_start INTEGER NOT NULL, stripe_customer TEXT, created INTEGER NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);`);
  old.prepare("INSERT INTO users (email, pass, credits, period_start, created) VALUES ('s@example.com', 'x:y', 10, ?, ?)").run(Date.now(), Date.now());
  old.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?, 1, ?)').run('plain-old-token', Date.now() + 60_000);
  old.close();

  const db = openDb(path);
  assert.equal((db.prepare('SELECT token FROM sessions').get() as any).token, sha256('plain-old-token'));
  assert.equal(userFromToken(db, 'plain-old-token')?.email, 's@example.com');
  db.close();
  // Opening again must not hash the hashes.
  const again = openDb(path);
  assert.equal(userFromToken(again, 'plain-old-token')?.email, 's@example.com');
  again.close();
  rmSync(path, { force: true }); rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
});
