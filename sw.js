/* TFP operator app — TEST hosting service worker (Stage I3a).
   Network-first: when the network answers, the device always gets the newest published files (the browser's HTTP
   cache is bypassed) and the copy kept here is refreshed. The kept copy is used only when the network fails or does
   not answer within NET_TIMEOUT_MS, so the app can still open offline after sign-in, as the integration plan
   requires. Only this site's own GET requests are handled: requests to the Receiver (POST, another origin), fonts
   and anything else go straight to the network untouched. Nothing here reads or changes IndexedDB or localStorage. */
const CACHE = 'tfp-test-shell';
const NET_TIMEOUT_MS = 8000;
const APP = 'prototype/operator_prototype.html';
const SHELL = ['./', 'index.html', APP, 'prototype/storage.js', 'prototype/sync.js', 'prototype/transport_gas.js',
  'assets/tfp-logo.png', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
  'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => Promise.all(SHELL.map(u => fetch(u, { cache: 'no-store' }).then(r => r.ok ? c.put(u, r) : null).catch(() => null))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('tfp-test-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const net = fetch(req, { cache: 'no-store' }).then(res => {
    if (res.ok && res.type === 'basic') cache.put(req.url.split('#')[0].split('?')[0], res.clone());
    return res;
  });
  const timeout = new Promise(r => setTimeout(r, NET_TIMEOUT_MS, null));
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
  } catch (err) { /* network failed: fall back to the kept copy below */ }
  const kept = await cache.match(req, { ignoreSearch: true }) ||
    (req.mode === 'navigate' ? await cache.match(APP) : null);
  if (kept) return kept;
  return net; // nothing kept: let the real network result (or error) through
}
