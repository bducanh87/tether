// Tether Safari-safe Service Worker (zero fetch interception — self-cleans legacy SW caches)
// Real-time WebSocket/WebRTC P2P sessions rely on native HTTP/2 & Cloudflare Edge caching (?v=...),
// avoiding iOS Safari suspended-ServiceWorker stalls when opening /r/* links from Camera QR scans.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .catch(() => {})
      .then(() => self.registration.unregister())
      .catch(() => {})
  );
});
