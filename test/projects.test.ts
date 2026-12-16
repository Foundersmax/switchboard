import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { registryFrom } from '../src/providers/index.ts';
import { demoProvider } from '../src/providers/demo.ts';
import type { Provider } from '../src/types.ts';
import { TITLE_PROMPT } from '../src/titles.ts';

test('projects group chats and add their instructions to every chat inside them', async () => {
  const systems: (string | undefined)[] = [];
  const spy = (id: string): Provider => { const demo = demoProvider(id); return { id, stream(req) { if (req.system !== TITLE_PROMPT) systems.push(req.system); return demo.stream(req); } }; };
  const server = createApp({ db: openDb(':memory:'), registry: registryFrom(['anthropic'].map(spy)), env: { TRUST_PROXY: '1' } as any }).listen(0);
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
    await me('/api/auth/signup', { email: 'pj@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'pj2@example.com', password: 'password123' });

    const trip = await (await me('/api/projects', { name: ' Lisbon trip ', instructions: 'Budget is 800 euros. Vegetarian.' })).json();
    assert.deepEqual([trip.name, trip.chats], ['Lisbon trip', 0]);
    assert.equal((await me('/api/projects', { name: 'lisbon TRIP' })).status, 400);
    assert.equal((await me('/api/projects', { name: '' })).status, 400);

    // A new chat started in the project carries its instructions; one outside doesn't.
    const inside = (await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Where to eat?', projectId: trip.id })))[0].id;
    assert.match(systems.at(-1)!, /<project_instructions>\nBudget is 800 euros\. Vegetarian\.\n<\/project_instructions>/);
    const outside = (await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Unrelated' })))[0].id;
    assert.ok(!systems.at(-1)!.includes('<project_instructions>'));
    await events(await me('/api/chat', { conversationId: inside, model: 'claude-haiku-5-5', message: 'And dessert?' }));
    assert.ok(systems.at(-1)!.includes('Vegetarian'));

    // Chats list says which project each is in; moving a chat in and out works.
    const list = async () => Object.fromEntries((await (await me('/api/conversations')).json()).map((c: any) => [c.id, c.projectId]));
    assert.deepEqual(await list(), { [inside]: trip.id, [outside]: null });
    await me(`/api/conversations/${outside}`, { projectId: trip.id }, 'PATCH');
    assert.equal((await (await me('/api/projects')).json()).projects[0].chats, 2);
    await me(`/api/conversations/${outside}`, { projectId: null }, 'PATCH');
    assert.equal((await list())[outside], null);

    // Branches stay in the project.
    const conv = await (await me(`/api/conversations/${inside}`)).json();
    const answerId = conv.messages.find((m: any) => m.role === 'assistant').id;
    const branch = await (await me(`/api/conversations/${inside}/branch`, { messageId: answerId })).json();
    assert.equal((await list())[branch.id], trip.id);

    // Edited instructions apply from the next message.
    await me(`/api/projects/${trip.id}`, { name: 'Lisbon trip', instructions: 'Budget is 600 euros.' }, 'PUT');
    await events(await me('/api/chat', { conversationId: inside, model: 'claude-haiku-5-5', message: 'Hotels?' }));
    assert.ok(systems.at(-1)!.includes('600 euros') && !systems.at(-1)!.includes('800'));

    // Nobody else can see, use or change it.
    assert.deepEqual((await (await other('/api/projects')).json()).projects, []);
    assert.equal((await other('/api/chat', { model: 'claude-haiku-5-5', message: 'x', projectId: trip.id })).status, 400);
    assert.equal((await other(`/api/projects/${trip.id}`, { name: 'Mine' }, 'PUT')).status, 400);
    await other(`/api/projects/${trip.id}`, undefined, 'DELETE');
    assert.equal((await (await me('/api/projects')).json()).projects.length, 1);

    const exported = await (await me('/api/me/export')).json();
    assert.deepEqual(exported.projects, [{ name: 'Lisbon trip', instructions: 'Budget is 600 euros.', files: [] }]);
    assert.equal(exported.conversations.find((c: any) => c.id === inside).project, 'Lisbon trip');

    // Deleting a project keeps its chats.
    await me(`/api/projects/${trip.id}`, undefined, 'DELETE');
    assert.deepEqual((await (await me('/api/projects')).json()).projects, []);
    assert.equal((await list())[inside], null);
  } finally { server.close(); }
});

test('the chat list can be narrowed to one project', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let cookie = '';
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
  };
  try {
    await call('/api/auth/signup', { email: 'pl@example.com', password: 'password123' });
    const p = await (await call('/api/projects', { name: 'Thesis' })).json();
    await (await call('/api/chat', { model: 'claude-haiku-5-5', message: 'Outline chapter 1', projectId: p.id })).text();
    await (await call('/api/chat', { model: 'claude-haiku-5-5', message: 'Something else' })).text();
    assert.deepEqual((await (await call(`/api/conversations?project=${p.id}`)).json()).map((c: any) => c.title), ['Outline chapter 1']);
    assert.equal((await (await call('/api/conversations')).json()).length, 2);
  } finally { server.close(); }
});

test('project files are read by every chat in the project, ahead of its first message', async () => {
  const seen: any[][] = [];
  const spy = (id: string): Provider => { const demo = demoProvider(id); return { id, stream(req) { if (req.system !== TITLE_PROMPT) seen.push(req.messages); return demo.stream(req); } }; };
  const server = createApp({ db: openDb(':memory:'), registry: registryFrom(['anthropic'].map(spy)), env: { TRUST_PROXY: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `10.6.0.${++n}`;
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, 'x-forwarded-for': ip }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie; return r;
    };
  };
  const events = async (r: Response) => (await r.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)));
  const doc = (name: string, text: string) => ({ name, mediaType: 'text/markdown', text });
  try {
    const me = client(), other = client();
    await me('/api/auth/signup', { email: 'pf@example.com', password: 'password123' });
    await other('/api/auth/signup', { email: 'pf2@example.com', password: 'password123' });
    const p = await (await me('/api/projects', { name: 'Handbook' })).json();

    const added = await (await me(`/api/projects/${p.id}/files`, { files: [doc('style.md', 'Use sentence case.'), doc('glossary.md', 'SB = Switchboard')] })).json();
    assert.deepEqual(added.files.map((f: any) => [f.name, f.chars]), [['style.md', 18], ['glossary.md', 16]]);
    assert.equal((await (await me('/api/projects')).json()).projects[0].files, 2);

    // A chat in the project gets them first, before anything attached to the message itself.
    const chat = (await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Title for the intro?', projectId: p.id, files: [doc('draft.md', 'Intro draft')] })))[0].id;
    assert.deepEqual(seen.at(-1)![0].files.map((f: any) => f.name), ['style.md', 'glossary.md', 'draft.md']);
    // Later turns carry them on the first message again (a stable prefix for caching), never on the new one.
    await events(await me('/api/chat', { conversationId: chat, model: 'claude-haiku-5-5', message: 'Shorter' }));
    assert.deepEqual(seen.at(-1)![0].files.map((f: any) => f.name), ['style.md', 'glossary.md', 'draft.md']);
    assert.equal(seen.at(-1)!.at(-1).files, undefined);
    // They are not copied into the chat itself.
    const stored = await (await me(`/api/conversations/${chat}`)).json();
    assert.deepEqual(stored.messages[0].files.map((f: any) => f.name), ['draft.md']);
    // Chats outside the project don't see them.
    await events(await me('/api/chat', { model: 'claude-haiku-5-5', message: 'Unrelated' }));
    assert.equal(seen.at(-1)![0].files, undefined);

    // Limits, ownership, removal.
    const many = Array.from({ length: 4 }, (_, i) => doc(`n${i}.md`, 'x'));
    await me(`/api/projects/${p.id}/files`, { files: many }); await me(`/api/projects/${p.id}/files`, { files: many });
    const over = await me(`/api/projects/${p.id}/files`, { files: [doc('one-too-many.md', 'x')] });
    assert.equal(over.status, 400); assert.match((await over.json()).error, /up to 10 files/);
    assert.equal((await other(`/api/projects/${p.id}/files`)).status, 400);
    assert.equal((await other(`/api/projects/${p.id}/files`, { files: [doc('x.md', 'x')] })).status, 400);
    const left = await (await me(`/api/projects/${p.id}/files/${added.files[0].id}`, undefined, 'DELETE')).json();
    assert.equal(left.files.length, 9); assert.ok(!left.files.some((f: any) => f.name === 'style.md'));

    const exported = await (await me('/api/me/export')).json();
    assert.equal(exported.projects[0].files.length, 9); assert.equal(exported.projects[0].files[0].text, 'SB = Switchboard');
  } finally { server.close(); }
});
