// Service worker: caches the game so it works offline once installed.
// Bump CACHE (and the ?v= numbers in index.html and below) when you change any files.
const CACHE = "mountain-slide-v8";

importScripts("./src/bonus.js?v=8"); // for hasOwnPack

const FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./src/style.css",
  "./src/bonus.js",
  "./src/game.js",
  "./assets/levels.dat",
  "./assets/pictures/tetons.jpg",
  "./assets/pictures/yosemite-falls.jpg",
  "./assets/pictures/rainbow-falls.jpg",
  "./assets/pictures/wildflowers.jpg",
  "./assets/pictures/turtle.jpg",
  "./assets/pictures/reef-fish.jpg",
  "./assets/pictures/coral-reef.jpg",
  "./assets/pictures/redwoods.jpg",
  "./assets/pictures/autumn-river.jpg",
  "./assets/pictures/autumn-falls.jpg",
  "./assets/pictures/cosmic-cliffs.jpg",
  "./assets/pictures/pillars.jpg",
  "./assets/pictures/saturn.jpg",
  "./assets/images/icon-180.png",
  "./assets/images/icon-192.png",
  "./assets/images/icon-512.png",
];

self.addEventListener("install", e => {
  // cache: "reload" skips the browser's short-term copy so the newest files are saved.
  e.waitUntil((async () => {
    // A device with its own copy of the bonus pack no longer needs the original.
    const own = await hasOwnPack().catch(() => false);
    const files = FILES.filter(f => !own || f !== "./" + PACK_URL);
    const cache = await caches.open(CACHE);
    await cache.addAll(files.map(f => new Request(f, { cache: "reload" })));
  })());
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

// Network first (so updates show up), fall back to cache when offline.
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }) // always check the site for a newer copy
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
