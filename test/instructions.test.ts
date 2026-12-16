import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import type { Provider } from '../src/types.ts';
import { TITLE_PROMPT } from '../src/titles.ts';

test('custom instructions are saved and sent to every model as part of the system prompt', async () => {
  const systems: (string | undefined)[] = [];
  const spy = (id: string): Provider => {
    const demo = demoProvider(id);
    return { id, stream(req) { if (req.system !== TITLE_PROMPT) systems.push(req.system); return demo.stream(req); } };
  };
  const registry = registryFrom(['anthropic', 'google'].map(spy));
  const server = createApp({ db: openDb(':memory:'), registry, env: {} as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let cookie = '';
  const call = async (path: string, body?: unknown, method = 'POST') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
  };
  try {
    await call('/api/auth/signup', { email: 'ci@example.com', password: 'password123' });
    await (await call('/api/chat', { model: 'claude-haiku-5-5', message: 'hi' })).text();
    assert.ok(!systems[0]!.includes('<user_instructions>'));

    const saved = await (await call('/api/me/instructions', { instructions: '  Answer in British English.  ' }, 'PUT')).json();
    assert.equal(saved.instructions, 'Answer in British English.');
    assert.equal((await (await call('/api/me', undefined, 'GET')).json()).instructions, 'Answer in British English.');

    await (await call('/api/chat', { model: 'claude-haiku-5-5', message: 'hi' })).text();
    await (await call('/api/compare', { models: ['claude-haiku-5-5', 'gemini-3.8-flash'], message: 'hi' })).text();
    assert.equal(systems.length, 4);
    for (const s of systems.slice(1)) assert.match(s!, /<user_instructions>\nAnswer in British English\.\n<\/user_instructions>/);

    assert.equal((await call('/api/me/instructions', { instructions: 'x'.repeat(4001) }, 'PUT')).status, 400);
  } finally { server.close(); }
});
