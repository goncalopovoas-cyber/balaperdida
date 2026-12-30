const CACHE = "bp-v10";
const ASSETS = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "vendor/three.min.js",
  "vendor/peerjs.min.js",
  "vendor/GLTFLoader.js",
  "vendor/SkeletonUtils.js",
  "assets/chars/ct.glb",
  "assets/chars/tr.glb",
  "assets/guns/ct-rifle.glb",
  "assets/guns/tr-rifle.glb",
  "assets/props/sandbags.glb",
  "assets/props/jersey.glb",
  "assets/props/drum.glb",
  "assets/props/crates.glb",
  "assets/props/stall.glb",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).catch(() => {}));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || new URL(event.request.url).pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        if (response.ok || response.type === "opaque") {
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
