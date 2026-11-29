/* Avísame · funciona sin conexión (la parte visual) y recibe los avisos de bajadas de precio.
   La página se pide primero a la red; sin conexión se usa la guardada. /api siempre va a la red. */
const VERSION = 'v1';
const CACHE = `avisame-${VERSION}`;
const CORE = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/badge-96.png', '/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(CORE.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    try {
      const html = await (await fetch('/', { cache: 'reload' })).text();
      const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
      await Promise.all(assets.map((u) => c.add(u).catch(() => {})));
    } catch { /* sin conexión */ }
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const c = await caches.open(CACHE);
      try { const res = await fetch(req); if (res.ok && !url.search) c.put('/', res.clone()); return res; }
      catch { return (await c.match('/')) || (await c.match('/index.html')) || Response.error(); }
    })());
    return;
  }
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(req);
    if (hit) return hit;
    try { const res = await fetch(req); if (res.ok && (url.pathname.startsWith('/assets/') || /\.(png|svg|webmanifest|woff2)$/.test(url.pathname))) c.put(req, res.clone()); return res; }
    catch { return hit || Response.error(); }
  })());
});

// ── avisos ──
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Avísame', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Avísame', {
    body: d.body || '',
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    image: d.image,
    tag: d.tag,
    renotify: !!d.tag,
    data: { url: d.url || '/#avisos' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/#avisos', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { await c.focus(); if ('navigate' in c) c.navigate(url).catch(() => {}); return; } }
    await self.clients.openWindow(url);
  })());
});
