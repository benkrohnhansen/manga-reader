// Service worker: caches the app so it opens and reads fully offline.
// VERSION is rewritten by tools/stamp_sw.py from a hash of the app files; a new
// value makes the iPad download the new app version on its next online launch.
const VERSION = "22eb86c0325c";
const CACHE = `manga-reader-${VERSION}`;
const FILES = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "css/app.css",
  "js/main.js",
  "js/db.js",
  "js/zip.js",
  "js/importer.js",
  "js/reader.js",
  "js/translator.js",
  "js/tutor.js",
  "js/voice.js",
  "js/viewport.js",
  "js/version.js",
  "js/ui.js",
  "js/pagetext.js",
  "js/usage.js",
  "js/claude.js",
  "js/settings.js",
  "js/vocab.js",
  "js/study.js",
  "js/gravity.js",
  "js/learn.js",
  "js/kanji.js",
  "vendor/anthropic.mjs",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("manga-reader-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Only the app's own files; API calls to api.anthropic.com go straight to the network.
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((hit) => hit || fetch(event.request)),
  );
});
