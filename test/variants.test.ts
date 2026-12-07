import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('retrying keeps earlier answers to switch between, and the chat continues from the one shown', async () => {
  const db = openDb(':memory:');
  const server = createApp({ db, env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.7.0.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const events = async (r: Response) => (await r.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'var@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'var2@example.com', password: 'password123' });
    const first = await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Name a colour' }));
    const conv = first[0].id;
    assert.equal(first.at(-1).variants, undefined); // one answer: nothing to switch between

    // Two retries on other models: three answers kept, the newest shown.
    await events(await me('/api/chat', { conversationId: conv, model: 'deepseek-chat', retry: true }));
    const third = await events(await me('/api/chat', { conversationId: conv, model: 'gemini-3.8-flash', retry: true }));
    assert.equal(third.at(-1).variants.ids.length, 3);
    assert.equal(third.at(-1).variants.index, 2);
    let c = await (await me(`/api/conversations/${conv}`)).json();
    assert.equal(c.messages.length, 2);
    assert.equal(c.messages[1].model, 'gemini-3.8-flash');
    assert.deepEqual(c.messages[1].variants, third.at(-1).variants);

    // Switch back to the first answer.
    const ids = third.at(-1).variants.ids;
    assert.equal((await other(`/api/conversations/${conv}/variant`, { id: ids[0] })).status, 404);
    assert.equal((await me(`/api/conversations/${conv}/variant`, { id: 999999 })).status, 400);
    const picked = await (await me(`/api/conversations/${conv}/variant`, { id: ids[0] })).json();
    assert.equal(picked.model, 'claude-haiku-5-5');
    assert.equal(picked.variants.index, 0);
    c = await (await me(`/api/conversations/${conv}`)).json();
    assert.equal(c.messages[1].model, 'claude-haiku-5-5');
    const md = await (await me(`/api/conversations/${conv}/markdown`)).text();
    assert.match(md, /\*\*Claude Haiku 5.5\*\*/);
    assert.doesNotMatch(md, /DeepSeek|Gemini/);

    // Moving on: the next message goes after the answer shown, and the alternatives are let go.
    const next = await events(await me('/api/chat', { conversationId: conv, model: 'claude-haiku-5-5', message: 'And another' }));
    assert.equal(next.at(-1).variants, undefined);
    c = await (await me(`/api/conversations/${conv}`)).json();
    assert.deepEqual(c.messages.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(c.messages[1].model, 'claude-haiku-5-5');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(conv) as any).n, 4);

    // Kept alternatives are capped.
    for (let i = 0; i < 10; i++) await events(await me('/api/chat', { conversationId: conv, model: 'claude-haiku-5-5', retry: true }));
    c = await (await me(`/api/conversations/${conv}`)).json();
    assert.equal(c.messages.at(-1).variants.ids.length, 8);
    assert.equal(c.messages.length, 4);
  } finally { server.close(); }
});
