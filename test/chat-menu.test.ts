import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('chats can be renamed, pinned to the top and exported as Markdown, by their owner only', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.4.0.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const chat = async (c: ReturnType<typeof client>, message: string, files?: unknown) =>
    JSON.parse((await (await c('/api/chat', { model: 'claude-haiku-5-5', message, files })).text()).split('\n\n')[0].slice(6)).id as number;
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'menu@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'menu2@example.com', password: 'password123' });
    const first = await chat(me, 'Plan the Q1 roadmap', [{ name: 'goals.txt', mediaType: 'text/plain', text: 'grow' }]);
    const second = await chat(me, 'Draft a hiring post');

    const titles = async () => (await (await me('/api/conversations')).json()).map((c: any) => `${c.pinned ? '*' : ''}${c.title}`);
    assert.deepEqual(await titles(), ['Draft a hiring post', 'Plan the Q1 roadmap']);

    assert.equal((await other(`/api/conversations/${first}`, { title: 'hijack' }, 'PATCH')).status, 404);
    assert.equal((await me(`/api/conversations/${first}`, { title: '   ' }, 'PATCH')).status, 400);
    const renamed = await (await me(`/api/conversations/${first}`, { title: '  Roadmap   2027 ', pinned: true }, 'PATCH')).json();
    assert.deepEqual([renamed.title, renamed.pinned], ['Roadmap 2027', true]);
    assert.deepEqual(await titles(), ['*Roadmap 2027', 'Draft a hiring post']); // pinned first, though older

    await me(`/api/conversations/${first}`, { pinned: false }, 'PATCH');
    assert.deepEqual(await titles(), ['Draft a hiring post', 'Roadmap 2027']);
    assert.equal((await (await me('/api/conversations?q=roadmap')).json())[0].pinned, false);

    const md = await me(`/api/conversations/${first}/markdown`);
    assert.match(md.headers.get('content-type')!, /text\/markdown/);
    assert.match(md.headers.get('content-disposition')!, /filename="roadmap-2027\.md"/);
    const text = await md.text();
    assert.match(text, /^# Roadmap 2027\n/);
    assert.match(text, /\*\*You\*\* · attached: goals\.txt\n\nPlan the Q1 roadmap/);
    assert.match(text, /\*\*Claude Haiku 5\.5\*\*\n\n\*\*Demo reply/);
    assert.equal((await other(`/api/conversations/${first}/markdown`)).status, 404);
    assert.equal(second > first, true);
  } finally { server.close(); }
});
