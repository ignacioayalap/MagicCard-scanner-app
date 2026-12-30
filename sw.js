const CACHE = "mtg-scanner-v21";
const ASSETS = ["./", "index.html", "styles.css?v=14", "fondo.webp", "fonts/enchanted-land.otf", "manifest.json"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" })))).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  // Fuentes e imágenes casi no cambian: primero la copia guardada.
  if (/\.(otf|webp)$/.test(url.pathname)) {
    event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)));
    return;
  }

  // Página, estilos y código van siempre juntos desde la red, para no mezclar versiones
  // después de un deploy. La copia guardada solo se usa sin conexión.
  event.respondWith(
    fetch(event.request.url, { cache: "no-cache" }).catch(async () => {
      return (await caches.match(event.request)) || Response.error();
    })
  );
});
