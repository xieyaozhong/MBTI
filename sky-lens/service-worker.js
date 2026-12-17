// 離線快取：整包 App 一起更新（同版本的檔案一定互相匹配），新版由 lib/updates.js 在適當時機切換。
const VERSION = '2.0.1';
const CACHE = `sky-lens-pwa-v${VERSION}`;
const INDEX_URL = './index.html';
const ASSETS = [
  './', INDEX_URL, './app.css', './main.js',
  './lib/astronomy.js', './lib/catalog.js', './lib/constellations.js', './lib/orientation.js',
  './lib/simbad.js', './lib/sky-data.js', './lib/solar-system.js', './lib/updates.js',
  './manifest.webmanifest', './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png',
];
const NETWORK_ONLY = ['/version.json', '/service-worker.js', '/recovery.html'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 任何一個檔案失敗就讓安裝失敗，避免留下半套新版。
    await Promise.all(ASSETS.map(async url => {
      const response = await fetch(url, { cache: 'reload' });
      if (!response.ok) throw new Error(`${url} ${response.status}`);
      await cache.put(url, response);
    }));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('sky-lens-pwa-') && key !== CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) client.postMessage({ type: 'SW_ACTIVATED', version: VERSION });
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'GET_VERSION') event.source?.postMessage({ type: 'SW_VERSION', version: VERSION });
});

async function fromCacheFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(fallbackUrl || request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok && !fallbackUrl) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NETWORK_ONLY.some(path => url.pathname.endsWith(path))) {
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => caches.match(request, { ignoreSearch: true }).then(hit => hit || Response.error())));
    return;
  }
  if (request.mode === 'navigate') {
    event.respondWith(fromCacheFirst(request, INDEX_URL));
    return;
  }
  event.respondWith(fromCacheFirst(request));
});
