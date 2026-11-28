const CACHE = "roadeye-v5";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./config.js",
  "./cloud.js",
  "./manifest.webmanifest",
  "./vendor/leaflet/leaflet.css",
  "./vendor/leaflet/leaflet.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

// Code and config are fetched from the network first, so a fresh deploy is
// never mixed with a stale cached app.js. Images and vendor files stay
// cache-first for instant, offline-friendly loads.
const NETWORK_FIRST = /\.(?:js|css|webmanifest)$/i;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function fromNetwork(req) {
  return fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Navigations: network first, fall back to the cached app shell.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => caches.match("./index.html").then((r) => r || caches.match("./")))
    );
    return;
  }

  // Same-origin assets.
  if (url.origin === self.location.origin) {
    if (NETWORK_FIRST.test(url.pathname)) {
      event.respondWith(fromNetwork(req).catch(() => caches.match(req)));
      return;
    }
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fromNetwork(req).catch(() => Response.error())
      )
    );
  }
  // Cross-origin (map tiles): straight to the network, never cached.
});
