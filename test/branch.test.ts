import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('a chat can be branched from any answer, leaving the original as it was', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.8.0.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const events = async (r: Response) => (await r.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'br@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'br2@example.com', password: 'password123' });
    const first = await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Plan a trip to Lisbon' }));
    const conv = first[0].id; const answer1 = first.at(-1).assistantMessageId;
    await events(await me('/api/chat', { conversationId: conv, model: 'claude-haiku-5-5', message: 'Make it three days' }));
    // A retried answer leaves an alternative behind; branches copy only the answer shown.
    await events(await me('/api/chat', { conversationId: conv, model: 'deepseek-chat', retry: true }));
    const credits = (await (await me('/api/me')).json()).credits;

    assert.equal((await other(`/api/conversations/${conv}/branch`, { messageId: answer1 })).status, 404);
    assert.equal((await me(`/api/conversations/${conv}/branch`, { messageId: 999999 })).status, 400);

    const { id } = await (await me(`/api/conversations/${conv}/branch`, { messageId: answer1 })).json();
    const branch = await (await me(`/api/conversations/${id}`)).json();
    assert.equal(branch.title, 'Plan a trip to Lisbon · branch');
    assert.deepEqual(branch.messages.map((m: any) => m.role), ['user', 'assistant']);
    assert.equal(branch.messages[0].content, 'Plan a trip to Lisbon');

    const whole = await (await me(`/api/conversations/${conv}`)).json();
    const full = await (await me(`/api/conversations/${conv}/branch`, { messageId: whole.messages.at(-1).id })).json();
    const copy = await (await me(`/api/conversations/${full.id}`)).json();
    assert.equal(copy.messages.length, 4);
    assert.equal(copy.messages[3].model, 'deepseek-chat');
    assert.equal(copy.messages[3].variants, undefined);
    assert.equal((await (await me('/api/me')).json()).credits, credits); // branching is free

    // The branch carries on by itself; the original is untouched and nothing was charged.
    await events(await me('/api/chat', { conversationId: id, model: 'claude-haiku-5-5', message: 'Actually, Porto instead' }));
    assert.equal((await (await me(`/api/conversations/${conv}`)).json()).messages.length, 4);
    assert.equal((await (await me(`/api/conversations/${id}`)).json()).messages.length, 4);
  } finally { server.close(); }
});
