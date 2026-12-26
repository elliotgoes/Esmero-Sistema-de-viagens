const CACHE_NAME = 'agencia-pwa-v1';
const CORE_ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/styles/tokens.css',
  '/styles/app.css',
  '/icons/app-icon.svg',
  '/icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Nunca fazer cache de APIs autenticadas ou streams SSE.
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && (url.pathname.startsWith('/styles/') || url.pathname.startsWith('/dist/') || url.pathname.startsWith('/icons/'))) {
          const clone = res.clone();
          void caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached ?? caches.match('/'))),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetHash = (event.notification.data && event.notification.data.link_hash) || '#/teamtalk';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          void client.focus();
          client.postMessage({ type: 'app:navigate', hash: targetHash });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(`/${targetHash}`);
      }
      return undefined;
    }),
  );
});
