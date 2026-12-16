import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('saved prompts: create, list, rename, guard, isolate, export, delete', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1', TRUST_PROXY: '1' } as any, mail: async () => {} }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.9.0.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  try {
    const me = client(), other = client();
    assert.equal((await me('/api/prompts')).status, 401);
    await me('/api/auth/signup', { email: 'pr@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'pr2@example.com', password: 'password123' });

    const tldr = await (await me('/api/prompts', { title: '  TL;DR ', body: 'Summarize this in three bullets:\n' })).json();
    assert.deepEqual({ title: tldr.title, body: tldr.body }, { title: 'TL;DR', body: 'Summarize this in three bullets:' });
    await me('/api/prompts', { title: 'Code review', body: 'Review this code for bugs.' });
    assert.deepEqual((await (await me('/api/prompts')).json()).prompts.map((p: any) => p.title), ['Code review', 'TL;DR']);

    // Names are required and unique (case aside); bodies can't be empty.
    for (const bad of [{ title: '', body: 'x' }, { title: 'x', body: '  ' }, { title: 'tl;dr', body: 'dup' }]) {
      const r = await me('/api/prompts', bad); assert.equal(r.status, 400); assert.ok((await r.json()).error);
    }
    const renamed = await (await me(`/api/prompts/${tldr.id}`, { title: 'Summary', body: 'Summarize in two lines.' }, 'PUT')).json();
    assert.equal(renamed.title, 'Summary');

    // Other people can neither see nor change them.
    assert.deepEqual((await (await other('/api/prompts')).json()).prompts, []);
    assert.equal((await other(`/api/prompts/${tldr.id}`, { title: 'Mine', body: 'x' }, 'PUT')).status, 400);
    await other(`/api/prompts/${tldr.id}`, undefined, 'DELETE');

    const exported = await (await me('/api/me/export')).json();
    assert.deepEqual(exported.prompts.map((p: any) => p.title), ['Code review', 'Summary']);

    await me(`/api/prompts/${tldr.id}`, undefined, 'DELETE');
    assert.deepEqual((await (await me('/api/prompts')).json()).prompts.map((p: any) => p.title), ['Code review']);
  } finally { server.close(); }
});
