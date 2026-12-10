// Service worker: caches the app shell only (HTML/CSS/JS/manifest/icon).
// It NEVER caches Firestore requests, so encrypted messages are not kept
// in the service worker cache and cannot reappear offline.

const CACHE_NAME = 'chat-shell-v1';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './firebase-config.js',
  './manifest.json',
  './icon.svg'
];

// Domains we must never touch (Firebase / Google APIs).
const NEVER_CACHE = [
  'firestore.googleapis.com',
  'firebase.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'identitytoolkit.googleapis.com',
  'googleapis.com'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function shouldNeverCache(url) {
  return NEVER_CACHE.some((d) => url.hostname.endsWith(d)) ||
         url.pathname.includes('/firebase/') ||
         url.protocol === 'chrome-extension:';
}

self.addEventListener('fetch', (event) => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept Firebase / cross-origin API traffic.
  if (!url.origin.startsWith(self.location.origin) || shouldNeverCache(url)) return;

  // App shell: cache-first, refresh in the background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const fetchPromise = fetch(request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
