// GangPlank's offline layer. Mid-Bay the signal often drops: the board then opens from the phone
// and shows the last timetable, alerts and marine advisories it fetched, marked with when they were
// saved. Boat positions and live predictions are never kept: old ones shown as live would mislead.
// Always network first, so a deploy reaches riders at once; the saved copy is only a fallback.
const CACHE = "gangplank-v1";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon.svg", "/icons/favicon-32.png", "/happy-path-logo.png"];
const SAVED = /^\/api\/(schedule|alerts|marine)$/; // never vessels or live
const WAIT_MS = 4000; // a page that can't load in this long is shown from the phone

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// The network's answer, saved for next time; else (offline, or too slow) the saved copy, with the
// time it was saved in X-Saved-At so the page can say so.
async function networkFirst(req, key, waitMs) {
  const cache = await caches.open(CACHE);
  const net = fetch(req).then(async (res) => {
    if (res.ok) {
      const body = await res.clone().blob(), headers = new Headers(res.headers);
      headers.set("X-Saved-At", new Date().toISOString());
      await cache.put(key, new Response(body, { status: res.status, statusText: res.statusText, headers }));
    }
    return res;
  });
  const saved = () => cache.match(key);
  try {
    if (!waitMs) return await net;
    const timeout = new Promise((resolve) => setTimeout(resolve, waitMs, null));
    const first = await Promise.race([net, timeout]);
    if (first) return first;
    return (await saved()) || (await net); // slow: the saved copy if there is one, else keep waiting
  } catch (err) {
    const s = await saved();
    if (s) return s;
    throw err;
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (req.mode === "navigate") return e.respondWith(networkFirst(req, "/", WAIT_MS));
  if (SAVED.test(url.pathname)) return e.respondWith(networkFirst(req, url.pathname, 0));
  if (SHELL.includes(url.pathname)) return e.respondWith(caches.match(url.pathname).then((r) => r || fetch(req)));
});
