import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import { quickTitle, cleanTitle, TITLE_PROMPT } from '../src/titles.ts';
import type { Provider } from '../src/types.ts';

test('quick titles come from the first line or sentence, without markup', () => {
  assert.equal(quickTitle('how do I sort a list in python? I tried sorted()'), 'How do I sort a list in python?');
  assert.equal(quickTitle('```js\nconst a = 1\n```\nwhy is this **slow**'), 'Why is this slow');
  assert.equal(quickTitle('see https://example.com/x please'), 'See please');
  assert.equal(quickTitle('', 'notes.pdf'), 'notes.pdf');
  const long = quickTitle('word '.repeat(30));
  assert.ok(long.length <= 61 && long.endsWith('…'));
  assert.equal(cleanTitle('Title: "Sorting lists in Python."'), 'Sorting lists in Python');
  assert.equal(cleanTitle('x'), null);
  assert.equal(cleanTitle('this is far too many words to be a short chat title'), null);
});

test('a model writes a short title after the first answer, free, and never over a rename', async () => {
  let gate: Promise<void> = Promise.resolve(); let open = () => {};
  const spy = (id: string): Provider => {
    const demo = demoProvider(id);
    return { id, async *stream(req) {
      if (req.system === TITLE_PROMPT) { await gate; yield { type: 'text', text: '"Python list sorting."' } as any; yield { type: 'usage', input: 40, output: 5 } as any; return; }
      yield* demo.stream(req);
    } };
  };
  const db = openDb(':memory:');
  const server = createApp({ db, registry: registryFrom(['anthropic'].map(spy)), env: {} as any }).listen(0);
  const settled = () => (server as any).settled();
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let cookie = '';
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
  };
  const chat = async (body: object) => (await (await call('/api/chat', { model: 'claude-haiku-5-5', ...body })).text())
    .split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  const titleOf = async (id: number) => (await (await call('/api/conversations')).json()).find((c: any) => c.id === id).title;
  try {
    await call('/api/auth/signup', { email: 'titles@example.com', password: 'password123' });
    const ev = await chat({ message: 'how do I sort a list in python? I keep getting None' });
    const id = ev.find((e) => e.type === 'conversation').id;
    const credits = ev.at(-1).credits;
    await settled();
    assert.equal(await titleOf(id), 'Python list sorting');

    // Free to the user: logged at zero credits, left out of their usage report, counted in our costs.
    const rows = db.prepare('SELECT purpose, credits FROM usage ORDER BY id').all() as any[];
    assert.deepEqual(rows.map((r) => [r.purpose, r.credits > 0]), [['chat', true], ['title', false]]);
    const usage = await (await call('/api/usage')).json();
    assert.equal(usage.byModel.reduce((n: number, m: any) => n + m.requests, 0), 1);
    assert.equal(usage.byModel.reduce((n: number, m: any) => n + m.credits, 0), credits);

    // A follow-up doesn't retitle; a rename before the model answers is kept.
    await chat({ conversationId: id, message: 'thanks' }); await settled();
    assert.equal(await titleOf(id), 'Python list sorting');
    gate = new Promise((r) => { open = r; });
    const ev2 = await chat({ message: 'what is a monad' });
    const id2 = ev2.find((e) => e.type === 'conversation').id;
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('My monad notes', id2);
    open(); await settled();
    assert.equal(await titleOf(id2), 'My monad notes');
  } finally { server.close(); }
});
