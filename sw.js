// sw.js — Listening Mirror service worker.
//
// Network-first for the shell. While online, each shell request
// goes to the network and revalidates against the server (so a deploy shows
// up on the next load — no more stale js/identity.js after an update, whatever
// its ?v= string). The last good copy is kept only as an offline fallback, so
// the archive still opens with no signal.
//
// Cross-origin calls (GitHub API, Supabase relay, Spotify, Last.fm, fonts)
// are never touched: they pass straight through to the browser.

const CACHE = "lm-shell-v3";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith("lm-shell-") && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never serve the former public Watch documents from older offline caches.
  if (/\/data\/ticket-(?:watches|watch-state)\.json$/.test(url.pathname)) {
    event.respondWith(new Response(null, { status: 404 }));
    return;
  }

  // These public thumbnails are immutable by URL. Use the browser HTTP
  // cache and its eviction policy, without copying them into the shell cache.
  const artworkDir = new URL("./assets/history-artwork/", self.location).pathname;
  if (req.destination === "image" && !url.search && url.pathname.startsWith(artworkDir)
      && /^[a-f0-9]{32}\.webp$/.test(url.pathname.slice(artworkDir.length))) {
    event.respondWith(fetch(req, { cache: "force-cache", redirect: "error" }));
    return;
  }

  const isPage = req.mode === "navigate";
  // Only the app itself is the offline shell. Other pages on the site (the
  // design reference, the Android debug page) pass straight through, so
  // opening one never replaces the cached app.
  const shellPath = new URL("./", self.location).pathname;
  if (isPage && url.pathname !== shellPath && url.pathname !== `${shellPath}index.html`) return;
  const isVaultCallback = isPage && (url.searchParams.has("lm_vault_auth")
    || (!url.searchParams.has("state") && (url.searchParams.has("code") || url.searchParams.has("error_code"))));
  // Keep the offline shell under a query-free key. Vault callbacks can use
  // that shell offline, but their credential-bearing responses never enter it.
  const pageKey = new URL("./", self.location).href;

  event.respondWith((async () => {
    try {
      // "no-cache" = always revalidate with the server (cheap 304 when
      // unchanged), never the browser's heuristic HTTP cache. A navigation
      // request can't be re-issued with options, so it's rebuilt from its URL.
      const fresh = isPage
        ? await fetch(new Request(req.url, { cache: isVaultCallback ? "no-store" : "no-cache", credentials: "same-origin" }))
        : await fetch(req, { cache: req.cache === "no-store" ? "no-store" : "no-cache" });
      if (!isVaultCallback && fresh.ok && fresh.type === "basic") {
        const copy = fresh.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(isPage ? pageKey : req, copy)).catch(() => {}));
      }
      return fresh;
    } catch (err) {
      const cached = await caches.match(isPage ? pageKey : req);
      if (cached) return cached;
      throw err;
    }
  })());
});
