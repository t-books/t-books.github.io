// TuSách service worker — offline reading support.
// Strategy:
//  - App shell (index.html, app.js, logo, manifest): cache-first + revalidate (stale-while-revalidate).
//  - CDN libraries (firebase, epub.js, JSZip, pdf.js, fonts): cache-first (immutable per versioned URL).
//  - RTDB (firebasedatabase.app) + Firebase Auth: NOT cached — the SDK handles its own offline persistence.
const CACHE_NAME = 'tusach-v1';
const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './manifest.json',
  './assets/logo.svg'
];
const CDN_PATTERNS = [
  /https:\/\/www\.gstatic\.com\/firebasejs\//,
  /https:\/\/cdn\.jsdelivr\.net\/npm\/(epubjs|jszip)@/,
  /https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/pdf\.js\//,
  /https:\/\/fonts\.googleapis\.com\//,
  /https:\/\/fonts\.gstatic\.com\//
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Never intercept Firebase RTDB/Auth — the SDK handles offline + reconnect itself.
  if (url.hostname.includes('firebasedatabase.app') ||
      url.hostname.includes('firebaseio.com') ||
      url.hostname.includes('firebaseapp.com') ||
      url.hostname.includes('googleapis.com/identitytoolkit')) {
    return;
  }

  // CDN libraries: cache-first (versioned URLs are immutable).
  if (CDN_PATTERNS.some(pattern => pattern.test(event.request.url))) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(response => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // App shell: stale-while-revalidate — serve from cache immediately (fast + offline), update in background.
  if (event.request.mode === 'navigate' || APP_SHELL.some(path => url.pathname.endsWith(path.replace('./', '/')))) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async cache => {
        const cached = await cache.match(event.request) || await cache.match('./index.html');
        const network = fetch(event.request).then(response => {
          if (response.ok) cache.put(event.request, response.clone());
          return response;
        }).catch(() => cached);
        return cached || network;
      })
    );
  }
});
