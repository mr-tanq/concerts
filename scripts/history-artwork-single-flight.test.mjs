import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const start = app.indexOf("let selfHistoryRoot = null;");
const end = app.indexOf("function renderRealmPanel()", start);
assert.ok(start >= 0 && end > start);
const source = app.slice(start, end).replace(/\bimport\("/g, 'localImport("');
const file = "0123456789abcdef0123456789abcdef.webp";
const catalog = { albums: { artist: { album: file } }, artists: {} };

function setup() {
  const calls = [], mounts = [], decodes = [];
  let release, reject;
  let response = new Promise((resolve, rej) => { release = resolve; reject = rej; });
  const panel = { appendChild() {} };
  const ctx = vm.createContext({
    ldeMode: "lde", inkShell: null, panel, AbortSignal,
    fetch(path, options) { calls.push({ path, options }); return response; },
    el: () => ({}), esc: String, playSong() {}, normalizeKey: x => String(x || "").toLowerCase(),
    bundledArtistPhoto: () => null, artistImages: new Map(),
    localImport: async path => path.includes("app-bridge") ? {
      mountListeningHistory(root, options) { mounts.push({ name: "history", options }); },
      mountWrapped(root, options) { mounts.push({ name: "wrapped", options }); }
    } : { findAlbumArtwork() {}, findArtwork() {} },
  });
  vm.runInContext(source, ctx);
  const successfulResponse = () => ({ ok: true, async json() { decodes.push("json"); return catalog; } });
  return { calls, mounts, decodes,
    startBoth: () => vm.runInContext("mountSelfHistory(panel); mountSelfWrapped(panel);", ctx),
    ready: () => vm.runInContext("Promise.all([selfHistoryReady, selfWrappedReady])", ctx),
    read: () => vm.runInContext("loadHistoryArtwork()", ctx),
    cache: () => vm.runInContext("historyArtwork", ctx),
    success: () => release(successfulResponse()),
    httpError: () => release({ ok: false, json() { throw Error("must not decode"); } }),
    parseError: () => release({ ok: true, json: async () => { throw Error("malformed"); } }),
    networkError: () => reject(Error("offline")),
    retry() { response = Promise.resolve(successfulResponse()); },
  };
}

test("History and Wrapped share one in-flight catalogue request and JSON decode", async () => {
  const h = setup();
  h.startBoth();
  const during = h.calls.length;
  h.success();
  await h.ready();
  if (process.env.LM_BOOT_BENCH === "1") console.log("Overlapping artwork fetches/decodes:", during, h.decodes.length);
  assert.equal(during, 1);
  assert.equal(h.decodes.length, 1);
  assert.deepEqual(h.mounts.map(x => x.name).sort(), ["history", "wrapped"]);
  for (const mount of h.mounts) assert.equal(mount.options.artworkFor({ artist: "Artist", album: "Album" }).album, "assets/history-artwork/" + file);
  assert.equal(h.calls[0].path, "data/history-artwork.json");
  assert.equal(h.calls[0].options.cache, "no-cache");
  assert.equal(h.calls[0].options.redirect, "error");
  assert.ok(h.calls[0].options.signal instanceof AbortSignal);
  assert.equal(await h.read(), catalog);
  assert.equal(h.calls.length, 1, "success stays cached for this page");
});

for (const failure of ["httpError", "parseError", "networkError"]) {
  test("artwork failure is shared and the next request can retry: " + failure, async () => {
    const h = setup();
    const a = h.read(), b = h.read();
    const during = h.calls.length;
    h[failure]();
    assert.deepEqual(await Promise.all([a, b]), [null, null]);
    assert.equal(during, 1);
    assert.equal(h.cache(), null);
    h.retry();
    assert.equal(await h.read(), catalog);
    assert.equal(h.calls.length, 2);
    assert.equal(await h.read(), catalog);
    assert.equal(h.calls.length, 2);
  });
}

test("failed shared artwork does not block either view or its fallbacks", async () => {
  const h = setup();
  h.startBoth();
  h.networkError();
  await h.ready();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.mounts.map(x => x.name).sort(), ["history", "wrapped"]);
  for (const mount of h.mounts) assert.equal(mount.options.artworkFor({ artist: "Artist", album: "Album" }).album, null);
  h.retry();
  assert.equal(await h.read(), catalog);
  assert.equal(h.calls.length, 2);
  for (const mount of h.mounts) assert.equal(mount.options.artworkFor({ artist: "Artist", album: "Album" }).album, "assets/history-artwork/" + file);
});
