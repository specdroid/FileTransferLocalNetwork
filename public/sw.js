const CACHE = 'lantern-shell-feat4';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/emojis.js', '/manifest.webmanifest', '/icon.svg', '/stickers/ball.gif', '/stickers/pulse.gif', '/stickers/spin.gif', '/stickers/heart.gif', '/stickers/blink.gif', '/stickers/bars.gif'];
/* Cache key ignores query strings so ?v= bumps never orphan entries. */
const cacheKey = (url) => url.origin + url.pathname;
self.addEventListener('install', (event) => event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL.map((p) => new Request(p, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (event) => event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  const key = cacheKey(url);
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); return res; }).catch(() => caches.match(key).then((m) => m || caches.match('/index.html'))));
  else event.respondWith(caches.match(key).then((cached) => cached || fetch(event.request).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); return res; })));
});
