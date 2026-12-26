// Network-first app shell so upgrades appear immediately; cache is the offline fallback.
const CACHE = 'chronos-v1.2';
const SHELL = [
  './', 'index.html', 'display.html', 'manifest.json', 'icons/icon.svg',
  'css/base.css', 'css/themes.css', 'css/layouts.css', 'css/components.css', 'css/admin.css',
  'js/state.js', 'js/time-engine.js', 'js/audio.js', 'js/ui.js', 'js/app.js', 'js/display-client.js',
  'js/modules/clock.js', 'js/modules/stopwatch.js', 'js/modules/timer.js', 'js/modules/customizer.js',
  'js/modules/devices.js', 'js/modules/dashboard.js', 'js/modules/cast.js', 'js/modules/admin.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (/\/(api|ws|healthz|readyz|metrics)(\/|$)/.test(url.pathname)) return;
  const isDisplay = /\/display(\/[^/]*)?$/.test(url.pathname);
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((c) => c.put(isDisplay ? 'display.html' : request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(isDisplay ? 'display.html' : request, { ignoreSearch: true })) || Response.error()),
  );
});
