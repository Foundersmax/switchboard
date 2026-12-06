import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('share links show a snapshot, update on request, hide attachments, and can be turned off', async () => {
  const server = createApp({ db: openDb(':memory:'), env: { DEMO_MODE: '1' } as any }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = () => {
    let cookie = '';
    return async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
      const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return r;
    };
  };
  try {
    const alice = client(), bob = client(), anon = client();
    await alice('/api/auth/signup', { email: 'alice@example.com', password: 'password123' });
    await bob('/api/auth/signup', { email: 'bob@example.com', password: 'password123' });
    const first = await (await alice('/api/chat', { model: 'claude-haiku-5-5', message: 'Plan the launch', files: [{ name: 'secret.txt', mediaType: 'text/plain', text: 'TOP SECRET' }] })).text();
    const id = JSON.parse(first.split('\n\n')[0].slice(6)).id;

    assert.equal((await bob(`/api/conversations/${id}/share`, {})).status, 404); // not Bob's chat
    const share = await (await alice(`/api/conversations/${id}/share`, {})).json();
    assert.match(share.url, /\/s\/[\w-]{22}$/);
    assert.equal(share.upToDate, true);
    const path = new URL(share.url).pathname;
    const token = path.split('/').pop();

    const page = await anon(path);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /share\.js/);

    const view = await (await anon(`/api/shared/${token}`)).json();
    assert.equal(view.title, 'Plan the launch');
    assert.equal(view.messages.length, 2);
    assert.deepEqual(view.messages[0].files, [{ name: 'secret.txt' }]);
    assert.ok(!JSON.stringify(view.messages[0]).includes('TOP SECRET')); // the file itself is not shared
    assert.equal(view.messages[1].model.label, 'Claude Haiku 5.5');

    // Later messages stay private until the link is updated.
    await (await alice('/api/chat', { conversationId: id, model: 'claude-haiku-5-5', message: 'private follow-up' })).text();
    assert.equal((await (await anon(`/api/shared/${token}`)).json()).messages.length, 2);
    assert.equal((await (await alice(`/api/conversations/${id}`)).json()).share.upToDate, false);
    const again = await (await alice(`/api/conversations/${id}/share`, {})).json();
    assert.equal(again.url, share.url); // same link
    assert.equal((await (await anon(`/api/shared/${token}`)).json()).messages.length, 4);

    await alice(`/api/conversations/${id}/share`, undefined, 'DELETE');
    assert.equal((await anon(`/api/shared/${token}`)).status, 404);
    assert.equal((await (await alice(`/api/conversations/${id}`)).json()).share, null);
  } finally { server.close(); }
});
