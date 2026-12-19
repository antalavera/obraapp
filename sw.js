/* Service Worker v3 — app completa sin red + actualización por versión (solo móvil/web; el PC no lo usa) */
importScripts('version.js');
const CACHE = 'obraapp-' + self.APP_VERSION + '-' + self.APP_BUILD;
const SHELL = [
  './', 'index.html', 'manifest.json', 'version.js', 'favicon.ico',
  'assets/app.css', 'assets/db.js', 'assets/geo.js', 'assets/dxf-viewer.js', 'assets/firma.js',
  'assets/drive-estudio.js', 'assets/drive-core.js', 'assets/app.js', 'assets/app-ext.js',
  'assets/brand-init.js', 'assets/notificaciones.js', 'assets/transcripcion.js', 'assets/drive-fix.js',
  'assets/vendor/leaflet/leaflet.js', 'assets/vendor/leaflet/leaflet.css',
  'assets/vendor/leaflet/images/marker-icon.png', 'assets/vendor/leaflet/images/marker-icon-2x.png',
  'assets/vendor/leaflet/images/marker-shadow.png',
  'assets/vendor/jspdf.umd.min.js', 'assets/vendor/jszip.min.js', 'assets/vendor/forge.min.js',
  'assets/icons/icon-192.png', 'assets/icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))   // todo o nada: nunca una versión a medias
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate') {                       // incluye la vuelta de Google con ?code=…
      e.respondWith(caches.match('index.html', { cacheName: CACHE }).then(r => r || fetch(req)));
      return;
    }
    e.respondWith(caches.match(req, { cacheName: CACHE, ignoreSearch: true }).then(r => r || fetch(req)));
    return;
  }
  // Tipografías: caché con refresco en segundo plano. El resto (Google APIs, Groq, mapas) va siempre directo a red.
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open(CACHE).then(c => c.match(req).then(hit => {
      const net = fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    })));
  }
});

/* Notificaciones */
self.addEventListener('message', e => {
  if (e.data?.type === 'SCHEDULE_NOTIFICATIONS') {
    self.registration.getNotifications().then(ns => ns.forEach(n => n.close()));
  }
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cls => {
      if (cls.length > 0) { cls[0].focus(); cls[0].postMessage({ type: 'NOTIFICATION_CLICK', data }); }
      else clients.openWindow(self.registration.scope);
    })
  );
});
