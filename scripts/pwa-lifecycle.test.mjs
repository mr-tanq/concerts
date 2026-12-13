import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("the service worker stays alive until an offline page is cached", async () => {
  const location = new URL("https://example.invalid/concerts/sw.js");
  const page = "https://example.invalid/concerts/";
  const handlers = new Map();
  const entries = new Map();
  let finishWrite;
  const write = new Promise((resolve) => { finishWrite = resolve; });
  const response = { ok: true, type: "basic", clone: () => ({ body: "offline shell" }) };
  let online = true;
  let networkRequest;
  let networkOptions;

  runInNewContext(readFileSync(new URL("../sw.js", import.meta.url), "utf8"), {
    URL, Request,
    self: { location, addEventListener: (type, handler) => handlers.set(type, handler) },
    fetch: async (request, options) => {
      networkRequest = request;
      networkOptions = options;
      if (!online) throw new Error("offline");
      return response;
    },
    caches: {
      open: async () => ({ put: async (key, value) => { await write; entries.set(key, value); } }),
      match: async (key) => entries.get(key),
    },
  });

  let result;
  const lifetime = [];
  const event = {
    request: { url: `${page}?view=archive`, method: "GET", mode: "navigate" },
    respondWith: (promise) => { result = promise; },
    waitUntil: (promise) => lifetime.push(promise),
  };
  handlers.get("fetch")(event);
  assert.equal(await result, response);
  assert.equal(lifetime.length, 1);
  assert.equal(entries.size, 0);
  finishWrite();
  await lifetime[0];
  assert.deepEqual([...entries.keys()], [page]);

  event.request.url = `${page}?lm_vault_auth=synthetic&code=synthetic`;
  handlers.get("fetch")(event);
  assert.equal(await result, response);
  assert.equal(networkRequest.cache, "no-store");
  assert.equal(lifetime.length, 1, "the auth response is never written to Cache Storage");

  const pageRequest = event.request;
  event.request = { url: `${page}assets/history-artwork/${"a".repeat(32)}.webp`, method: "GET", destination: "image" };
  handlers.get("fetch")(event);
  assert.equal(await result, response);
  assert.equal(networkOptions.cache, "force-cache");
  assert.equal(networkOptions.redirect, "error");
  assert.equal(lifetime.length, 1, "immutable thumbnails do not duplicate bytes in the shell cache");
  event.request = pageRequest;

  online = false;
  handlers.get("fetch")(event);
  assert.deepEqual(await result, { body: "offline shell" });
});

test("other pages on the site never replace the cached app shell", async () => {
  const location = new URL("https://example.invalid/concerts/sw.js");
  const handlers = new Map();
  const puts = [];
  runInNewContext(readFileSync(new URL("../sw.js", import.meta.url), "utf8"), {
    URL, Request,
    self: { location, addEventListener: (type, handler) => handlers.set(type, handler) },
    fetch: async () => ({ ok: true, type: "basic", clone: () => ({}) }),
    caches: { open: async () => ({ put: async (key) => { puts.push(key); } }), match: async () => undefined },
  });
  for (const url of [
    "https://example.invalid/concerts/design/ink-strata/",
    "https://example.invalid/concerts/mirror-android-debug.html",
  ]) {
    let answered = false;
    handlers.get("fetch")({
      request: { url, method: "GET", mode: "navigate" },
      respondWith: () => { answered = true; },
      waitUntil: () => {},
    });
    assert.equal(answered, false, `${url} is left to the network`);
  }
  for (const url of ["https://example.invalid/concerts/", "https://example.invalid/concerts/index.html"]) {
    let result;
    const lifetime = [];
    handlers.get("fetch")({
      request: { url, method: "GET", mode: "navigate" },
      respondWith: (p) => { result = p; },
      waitUntil: (p) => lifetime.push(p),
    });
    await result;
    await Promise.all(lifetime);
  }
  assert.deepEqual(puts, ["https://example.invalid/concerts/", "https://example.invalid/concerts/"]);
});
