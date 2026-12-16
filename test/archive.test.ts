import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';

test('archived chats leave the list, stay searchable, and come back when you carry on', async () => {
  const server = createApp({ db: openDb(':memory:'), registry: registryFrom([demoProvider('anthropic')]), env: { TRUST_PROXY: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ipAddr = `10.0.7.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ipAddr }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const chat = async (call: ReturnType<typeof client>, body: object) => (await (await call('/api/chat', { model: 'claude-haiku-5-5', ...body })).text())
    .split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === 'conversation').id as number;
  const titles = async (call: ReturnType<typeof client>, q = '') => (await (await call('/api/conversations' + q)).json()).map((c: any) => c.title);
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'arch@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'arch2@example.com', password: 'password123' });
    const a = await chat(me, { message: 'Old trip plans to Lisbon' });
    await chat(me, { message: 'Current work' });
    await me(`/api/conversations/${a}`, { pinned: true }, 'PATCH');

    const r = await (await me(`/api/conversations/${a}`, { archived: true }, 'PATCH')).json();
    assert.equal(r.archived, true); assert.equal(r.pinned, false, 'archiving unpins');
    assert.deepEqual(await titles(me), ['Current work']);
    assert.deepEqual(await titles(me, '?archived=1'), ['Old trip plans to Lisbon']);
    const found = await (await me('/api/conversations?q=lisbon')).json();
    assert.deepEqual(found.map((c: any) => [c.title, c.archived]), [['Old trip plans to Lisbon', true]]);
    assert.equal((await me(`/api/conversations/${a}`)).status, 200, 'still opens');
    const exported = await (await me('/api/me/export')).json();
    assert.deepEqual(exported.conversations.map((c: any) => c.archived), [true, false]);

    // Only the owner can archive.
    assert.equal((await other(`/api/conversations/${a}`, { archived: false }, 'PATCH')).status, 404);

    // Writing in an archived chat brings it back.
    await chat(me, { conversationId: a, message: 'One more thing' });
    assert.deepEqual(await titles(me, '?archived=1'), []);
    assert.deepEqual(await titles(me), ['Old trip plans to Lisbon', 'Current work']);

    // And unarchiving does too.
    await me(`/api/conversations/${a}`, { archived: true }, 'PATCH');
    await me(`/api/conversations/${a}`, { archived: false }, 'PATCH');
    assert.equal((await titles(me)).length, 2);
  } finally { server.close(); }
});
