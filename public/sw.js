// Network first, so a deploy shows up on the next load; the cached copy is
// only for when the network is gone. API calls are never cached.
const CACHE = 'switchboard-v6';
const SHELL = ['/', '/theme.js', '/styles.css', '/app.js', '/md.js', '/manifest.webmanifest', '/icon-192.png', '/fonts/Geist.woff2', '/fonts/GeistMono.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/healthz') return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && SHELL.includes(url.pathname)) (await caches.open(CACHE)).put(url.pathname, res.clone());
      return res;
    } catch (err) {
      const hit = await caches.match(req.mode === 'navigate' && url.pathname === '/' ? '/' : url.pathname);
      if (hit) return hit;
      throw err;
    }
  })());
});
