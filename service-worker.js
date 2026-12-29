// Service worker:
// 1. Caches the app shell only (HTML/CSS/JS/manifest/icon).
//    It NEVER caches Firestore or FCM requests, so encrypted messages are
//    never kept in the service worker cache.
// 2. Receives Firebase Cloud Messaging (FCM) Web Push notifications when
//    the app is in the background or completely closed (mobile data on).

importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

const CACHE_NAME = 'chat-shell-v2';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './firebase-config.js',
  './manifest.json',
  './icon.svg'
];

// Domains we must never cache (Firebase / Google APIs).
const NEVER_CACHE = [
  'firestore.googleapis.com',
  'firebase.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'fcm.googleapis.com',
  'fcmregistrations.googleapis.com',
  'identitytoolkit.googleapis.com',
  'googleapis.com'
];

// ---------- FCM background push setup ----------
// Keep in sync with firebase-config.js (classic service workers cannot use ES import).
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDiJqhvrjYBnss5cgMoomugucQIEhPJ5wQ",
  authDomain: "cloud-native-practical-509908.firebaseapp.com",
  projectId: "cloud-native-practical-509908",
  storageBucket: "cloud-native-practical-509908.appspot.com",
  messagingSenderId: "797136502539",
  appId: "1:797136502539:web:00a18251881b83483eac0e"
};

try {
  firebase.initializeApp(FIREBASE_CONFIG);
  const messaging = firebase.messaging();

  // Handles background/data-only FCM messages.
  // When the backend sends a `notification` + `webpush` payload (needed for
  // reliable iOS Safari 16.4+ & Android Chrome closed-app delivery), Firebase
  // automatically displays it — so we only call showNotification manually when
  // `payload.notification` is absent to avoid duplicate alerts.
  messaging.onBackgroundMessage((payload) => {
    if (payload && payload.notification) {
      return;
    }

    const title = payload?.data?.title || 'Private Chat';
    const options = {
      body: payload?.data?.body || 'New encrypted message',
      icon: './icon.svg',
      badge: './icon.svg',
      tag: 'private-chat-msg',
      renotify: true,
      data: {
        url: payload?.data?.url || './index.html'
      }
    };

    return self.registration.showNotification(title, options);
  });
} catch (err) {
  // Never block offline app-shell caching if messaging isn't supported.
  console.warn('[SW] FCM init skipped:', err);
}

// Open or focus the chat when the user taps a notification.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(
    event.notification?.data?.url || './index.html',
    self.registration.scope
  ).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

// ---------- App-shell cache lifecycle ----------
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
