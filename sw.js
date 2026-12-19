/* Gleisblick – Service Worker
   - App startet auch ohne Netz (Oberfläche aus dem Speicher)
   - Live-Zugdaten (Transitous) und Kartenkacheln kommen immer frisch aus dem Netz
   - Bei Änderungen VERSION hochzählen, dann zeigt die App „Neue Version“ an */
const VERSION = '1.9.0';
const SHELL = 'gleisblick-shell-' + VERSION;
const LIB = 'gleisblick-lib';
const SHELL_FILES = ['./', './manifest.webmanifest', './favicon.svg', './icon-192.png', './icon-512.png', './icon-maskable.png', './apple-touch-icon.png'];
const LIB_FILES = [
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await shell.addAll(SHELL_FILES.map(u => new Request(u, { cache: 'reload' })));
    try {
      const lib = await caches.open(LIB);
      for (const u of LIB_FILES) {
        if (await lib.match(u)) continue;
        const r = await fetch(u, { mode: 'cors' });
        if (r.ok) await lib.put(u, r);
      }
    } catch (e) { /* wird beim ersten Laden nachgeholt */ }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('gleisblick-shell-') && k !== SHELL) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

/* Ausstiegs-Erinnerung: Die Push-Nachricht ist leer, der Text kommt vom eigenen Worker */
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let msgs = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch('/api/push/msg', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-Gleisblick': '1' }, body: JSON.stringify({ endpoint: sub ? sub.endpoint : '' }) });
      if (r.ok) msgs = (await r.json()).messages || [];
    } catch (e) { /* unten Ersatztext */ }
    if (!msgs.length) msgs = [{ title: 'Gleich aussteigen', body: 'Dein Halt kommt gleich.', tag: 'wecker', url: '/' }];
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) c.postMessage({ type: 'wecker' });
    for (const m of msgs) {
      await self.registration.showNotification(m.title, {
        body: m.body, tag: m.tag || 'wecker', renotify: true, requireInteraction: true,
        vibrate: [400, 200, 400, 200, 400], icon: './icon-192.png', badge: './icon-192.png', data: { url: m.url || '/' }
      });
    }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if ('focus' in c) { await c.focus(); try { if ('navigate' in c) await c.navigate(url); } catch (e) { /* bleibt */ } return; }
    }
    await self.clients.openWindow(url);
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/api/')) return; // Live-Abfragen über den Worker nie zwischenspeichern
    event.respondWith(req.mode === 'navigate' ? pageNetworkFirst(req) : staleWhileRevalidate(req));
    return;
  }
  if (url.hostname === 'cdnjs.cloudflare.com') {
    event.respondWith(cacheFirst(req));
  }
  // Alles andere (Transitous, Kartenkacheln, bahn.expert) geht unverändert ins Netz.
});

async function pageNetworkFirst(req) {
  const shell = await caches.open(SHELL);
  try {
    const r = await fetch(req);
    if (r.ok && !r.redirected) await shell.put('./', r.clone());
    return r;
  } catch (e) {
    return (await shell.match('./')) || Response.error();
  }
}

async function staleWhileRevalidate(req) {
  const shell = await caches.open(SHELL);
  const hit = await shell.match(req, { ignoreSearch: true });
  const net = fetch(req).then(r => {
    if (r.ok && !r.redirected) shell.put(req, r.clone());
    return r;
  }).catch(() => null);
  return hit || (await net) || Response.error();
}

async function cacheFirst(req) {
  const lib = await caches.open(LIB);
  const hit = await lib.match(req.url);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) lib.put(req.url, r.clone());
  return r;
}
