// Tether Lightweight PWA Service Worker (Safari-friendly, never caches /r/* room URLs)
const CACHE_NAME = 'tether-shell-v15';
const STATIC_PREFIXES = ['/css/', '/js/', '/assets/'];
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', () => {
  // Avoid firing 14 simultaneous precache fetches during initial mobile page load
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function isCacheableStatic(pathname) {
  return (
    pathname === '/manifest.webmanifest' ||
    STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SW network timeout')), ms);
    fetch(req)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept navigations (/ or /r/<slug>), WebSocket, health, or API endpoints
  if (req.mode === 'navigate' || !isCacheableStatic(url.pathname)) {
    return;
  }

  // Static JS/CSS/SVG: fast network with 4s timeout -> instant cache fallback on flaky mobile links
  event.respondWith(
    fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        return fetch(req);
      })
  );
});
