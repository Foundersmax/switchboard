import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('a Compare answer becomes a chat from the server\'s own copy, only for its owner, at no extra cost', async () => {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.3.0.${++n}`;
    return async (path: string, body?: unknown) => {
      const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const events = (t: string) => t.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'cmp@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'other@example.com', password: 'password123' });

    const evs = events(await (await me('/api/compare', {
      message: 'Name three rivers', models: ['claude-haiku-5-5', 'gemini-3.8-flash'],
      files: [{ name: 'notes.txt', mediaType: 'text/plain', text: 'Prefer European rivers.' }],
    })).text());
    const done = evs.filter((e) => e.type === 'done');
    assert.equal(done.length, 2);
    const gemini = done.find((e) => e.model === 'gemini-3.8-flash');
    const compareId = gemini.compareId;
    const answer = evs.filter((e) => e.type === 'text' && e.lane === gemini.lane).map((e) => e.text).join('');

    assert.equal((await other('/api/compare/continue', { compareId, lane: gemini.lane })).status, 404); // not theirs
    assert.equal((await me('/api/compare/continue', { compareId: 'made-up', lane: 0 })).status, 404);

    const before = (await (await me('/api/me')).json()).credits;
    const r = await (await me('/api/compare/continue', { compareId, lane: gemini.lane, text: 'forged answer' })).json();
    assert.equal(r.model, 'gemini-3.8-flash');
    assert.equal((await (await me('/api/me')).json()).credits, before); // already paid for in Compare

    const chat = await (await me(`/api/conversations/${r.id}`)).json();
    assert.equal(chat.title, 'Name three rivers');
    assert.deepEqual(chat.messages.map((m: any) => [m.role, m.model]), [['user', null], ['assistant', 'gemini-3.8-flash']]);
    assert.equal(chat.messages[1].content, answer); // the real answer, not anything the client sent
    assert.equal(chat.messages[1].route, 'picked from Compare');
    assert.deepEqual(chat.messages[0].files, [{ name: 'notes.txt' }]);

    // The thread carries on from the picked answer, with the document still attached.
    const next = events(await (await me('/api/chat', { conversationId: r.id, model: 'gemini-3.8-flash', message: 'Which is longest?' })).text());
    assert.ok(next.some((e) => e.type === 'done'));
    assert.equal((await (await me(`/api/conversations/${r.id}`)).json()).messages.length, 4);
  } finally { server.close(); }
});
