import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import type { Provider } from '../src/types.ts';

test('temporary chats are answered with the full thread but leave nothing behind except usage', async () => {
  const seen: any[] = [];
  const spy = (id: string): Provider => { const demo = demoProvider(id); return { id, stream(req) { seen.push(req); return demo.stream(req); } }; };
  const db = openDb(':memory:');
  const server = createApp({ db, registry: registryFrom(['anthropic'].map(spy)), env: {} as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let cookie = '';
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
  };
  const events = async (r: Response) => (await r.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  try {
    assert.equal((await call('/api/chat/temporary', { message: 'hi' })).status, 401);
    await call('/api/auth/signup', { email: 'tmp@example.com', password: 'password123' });
    await call('/api/me/instructions', { instructions: 'Be brief.' }, 'PUT');
    const before = (await (await call('/api/me')).json()).credits;

    const first = await events(await call('/api/chat/temporary', { model: 'claude-haiku-5-5', message: 'My code word is heron.' }));
    const done = first.at(-1);
    assert.equal(done.type, 'done'); assert.ok(done.credits > 0);
    assert.equal(done.assistantMessageId, undefined); assert.ok(!first.some((e) => e.type === 'conversation'));
    const answer = first.filter((e) => e.type === 'text').map((e) => e.text).join('');

    // The browser sends the thread back; the model sees all of it, with the user's own instructions.
    await events(await call('/api/chat/temporary', { model: 'claude-haiku-5-5', message: 'What was it?', history: [{ role: 'user', content: 'My code word is heron.' }, { role: 'assistant', content: answer }] }));
    assert.deepEqual(seen.at(-1).messages.map((m: any) => m.content), ['My code word is heron.', answer, 'What was it?']);
    assert.match(seen.at(-1).system, /Be brief\./);

    // Nothing saved: no chats, no messages, nothing to search. Credits and usage are still recorded.
    assert.deepEqual(await (await call('/api/conversations')).json(), []);
    assert.deepEqual(await (await call('/api/conversations?q=heron')).json(), []);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as any).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM usage').get() as any).n, 2);
    assert.ok((await (await call('/api/me')).json()).credits < before);

    // A thread that doesn't alternate, or is too long, is refused.
    for (const history of [[{ role: 'user', content: 'a' }], [{ role: 'assistant', content: 'a' }, { role: 'user', content: 'b' }], [{ role: 'user', content: 1 }, { role: 'assistant', content: 'x' }],
      Array.from({ length: 202 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }))]) {
      const r = await call('/api/chat/temporary', { model: 'claude-haiku-5-5', message: 'next', history });
      assert.equal(r.status, 400); assert.match((await r.json()).error, /Start a new one/);
    }
  } finally { server.close(); }
});
