import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, snippet } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('snippet centres on the match and trims long text', () => {
  const text = 'a'.repeat(200) + ' the Quarterly\n\nplan ' + 'b'.repeat(200);
  const s = snippet(text, 'quarterly plan');
  assert.ok(s.startsWith('…') && s.endsWith('…'));
  assert.ok(s.includes('Quarterly plan'));
  assert.equal(snippet('short', 'x'), 'short');
});

test('search finds chats by title or message, only your own, with literal % and _', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = () => {
    let cookie = '';
    return async (path: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return body ? r.text() : r.json();
    };
  };
  try {
    const alice = client(), bob = client();
    await alice('/api/auth/signup', { email: 'alice@example.com', password: 'password123' });
    await bob('/api/auth/signup', { email: 'bob@example.com', password: 'password123' });
    await alice('/api/chat', { model: 'claude-haiku-5-5', message: 'Pricing for Postgres hosting' });
    const first = await alice('/api/chat', { model: 'claude-haiku-5-5', message: 'Draft a launch tweet' });
    const id = JSON.parse(first.split('\n\n')[0].slice(6)).id;
    await alice('/api/chat', { conversationId: id, model: 'claude-haiku-5-5', message: 'Mention the 50% discount' });
    await bob('/api/chat', { model: 'claude-haiku-5-5', message: 'postgres backups' });

    const byTitle = await alice('/api/conversations?q=POSTGRES');
    assert.equal(byTitle[0].snippet, undefined);
    assert.deepEqual(byTitle.map((c: any) => c.title), ['Pricing for Postgres hosting']);

    const byMessage = await alice('/api/conversations?q=50%25 disc');
    assert.equal(byMessage.length, 1);
    assert.equal(byMessage[0].id, id);
    assert.match(byMessage[0].snippet, /50% discount/);

    assert.equal((await alice('/api/conversations?q=%25')).length, 1); // only the chat that really has a %
    assert.equal((await alice('/api/conversations?q=_')).length, 0);
    assert.equal((await alice('/api/conversations')).length, 2);
  } finally { server.close(); }
});
