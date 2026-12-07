import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { openDb } from '../src/db.ts';

test('the app is installable: manifest, icons and service worker are served', async () => {
  const server = createApp({ db: openDb(':memory:'), env: {} }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const manifest = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
    const m = await manifest.json();
    assert.equal(m.display, 'standalone');
    for (const icon of m.icons) {
      const r = await fetch(base + icon.src);
      assert.equal(r.status, 200, icon.src);
      assert.equal(r.headers.get('content-type'), 'image/png');
    }
    assert.ok(m.icons.some((i: any) => i.purpose === 'maskable'));

    const sw = await fetch(`${base}/sw.js`);
    assert.equal(sw.headers.get('content-type'), 'text/javascript');
    assert.equal(sw.headers.get('cache-control'), 'no-cache'); // a new worker must reach users on the next load
    const html = await (await fetch(base)).text();
    assert.match(html, /rel="manifest"/);
    assert.match(html, /apple-touch-icon/);
  } finally { server.close(); }
});
