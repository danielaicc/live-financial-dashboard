// Shell-only service worker for Phone/PWA support (Issue #29).
//
// Security rule: NEVER cache /api/*, /mcp, /login, /logout, or any page/response
// carrying financial data. Only the fixed static shell and /offline.html live
// in Cache Storage so a lost phone holds zero financial data.
const CACHE_NAME = 'pfd-shell-v1';

const SHELL_ASSETS = [
  '/offline.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/styles.css',
  '/theme.js',
  '/fonts/geist-latin.woff2',
];

const SHELL_SET = new Set(SHELL_ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept or cache API calls, MCP, auth, or link-completion routes.
  const p = url.pathname;
  if (
    p.startsWith('/api/') ||
    p === '/mcp' ||
    p.startsWith('/mcp/') ||
    p === '/login' ||
    p === '/logout' ||
    p === '/authorize' ||
    p.startsWith('/authorize/') ||
    p === '/token' ||
    p === '/register' ||
    p === '/revoke' ||
    p.startsWith('/.well-known/') ||
    p === '/healthz'
  ) {
    return;
  }

  // Page navigations ALWAYS go to the network first so sign-in/cookies behave
  // identically to a normal browser; only when the host is unreachable do we
  // answer with the friendly offline page.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(async () => {
        const cached = await caches.match('/offline.html');
        return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
      })
    );
    return;
  }

  // Static shell allow-list only: never cache anything outside SHELL_SET.
  if (!SHELL_SET.has(p)) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
