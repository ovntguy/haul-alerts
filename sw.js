// Raise this number with EVERY release that changes any file below. Phones keep the old version until it changes.
const CACHE = 'haul-alerts-v25';
const FILES = ['./', './index.html', './core.js', './app.js', './manifest.json', './icon.svg'];
// The whole version is downloaded together or not at all. It takes over once the app is closed,
// so one page never mixes files from two versions.
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return; // never cache TomTom calls
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).then(hit => hit || fetch(e.request)));
});
