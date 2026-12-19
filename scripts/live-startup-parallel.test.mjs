import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Run the actual boot function, replacing only the shell import with a
// controllable stand-in. Every read gets synthetic data; no network or writes.
const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const initSource = app.slice(app.indexOf("async function init()"))
  .replace(/\binit\(\);\s*$/, "")
  .replace(/import\("\.\/ink\/shell\.js[^"]*"\)/, "importShell()");
const livePaths = [
  "data/recommendations.json", "data/planned.json", "data/recommendation-history.json",
  "data/podiuminfo-cache.json", "data/artist-images.json", "data/festival-images.json",
];
const archivePaths = [
  "data/archive.json", "data/setlists.json", "data/identity.json",
  "data/artist-origins.json", "data/listening-timeseries.json",
];
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
function boot({ ink = true, search = "", failedPath = "", shellDelay, dataDelay } = {}) {
  const calls = [], errors = [], shell = deferred(), live = deferred();
  const panel = { childElementCount: 0, addEventListener() {}, appendChild() {} };
  const doc = { getElementById: () => panel, addEventListener() {}, querySelector: () => null,
    documentElement: { classList: { remove() { calls.push("classic-fallback"); } } } };
  const read = async path => {
    calls.push(path);
    if (livePaths.includes(path)) await live.promise;
    if (path === failedPath) throw new Error("offline");
    if (path.includes("recommendation-history")) return { dismissedIds: [] };
    if (path.includes("podiuminfo-cache")) return { entries: {} };
    if (path.includes("artist-images")) return { artists: {} };
    if (path.includes("festival-images")) return { editions: {} };
    return { concerts: [] };
  };
  const ctx = vm.createContext({
    TABS: ["mirror", "realm", "concerts", "identity", "archive"],
    document: doc, location: { search }, URLSearchParams, inkShellOn: ink, inkShell: null,
    adoptConfigFromUrl() {}, markConnected() {}, beginVaultRead() {}, handleVaultCallback() {},
    el: () => ({}), esc: x => x, initMirror() {}, inkShellApp: () => ({}),
    async importShell() {
      calls.push("shell-start");
      return { mountShell: async () => { await shell.promise; calls.push("shell-ready"); return {}; },
        firstShellTab: () => "today", readStartOn() {} };
    },
    setActiveTab(tab) { calls.push("tab:" + tab); },
    watchSheetRoot() {}, initSheetGestures() {}, startPage() {},
    loadRequiredJSON: read, loadJSON: read,
    festivalImages: new Map(), artistImages: new Map(), concertImageBySourceId: new Map(),
    concertImageByVenueDate: new Map(), concertImageByArtist: new Map(),
    usableConcertImageForArtists: () => true,
    renderConcerts(...args) { calls.push("live-render"); if (args.length !== 3) throw new Error("missing inputs"); },
    showTabLoadError(tabs) { calls.push("error:" + tabs.join(",")); },
    setlists: new Map(), archiveViewData: null, refreshArchiveViews() { calls.push("archive-render"); },
    getGithubConfig: () => null, startListeningData() {}, inkDeepLink: null,
    console: { error: x => errors.push(x) }, queueMicrotask,
  });
  const start = performance.now();
  if (shellDelay != null) setTimeout(shell.resolve, shellDelay);
  // Start the artificial network latency when the first Live request starts.
  if (dataDelay != null) {
    const original = ctx.loadRequiredJSON;
    let launched = false;
    ctx.loadRequiredJSON = path => {
      if (!launched && livePaths.includes(path)) { launched = true; setTimeout(live.resolve, dataDelay); }
      return original(path);
    };
  }
  const done = vm.runInContext(initSource + "\ninit();", ctx);
  return { calls, errors, shell, live, done, start };
}

test("Ink shell and Live reads overlap; render still waits for shell and all six reads", async () => {
  const h = boot();
  await turn();
  const started = h.calls.filter(x => livePaths.includes(x));
  h.live.resolve(); await turn();
  const renderedEarly = h.calls.includes("live-render");
  h.shell.resolve(); await h.done;
  assert.deepEqual(started, livePaths);
  assert.equal(renderedEarly, false);
  assert.ok(h.calls.indexOf("tab:today") < h.calls.indexOf("live-render"));
  assert.deepEqual(h.calls.filter(x => livePaths.includes(x)), livePaths);
  assert.deepEqual(h.calls.filter(x => archivePaths.includes(x)), archivePaths);
  assert.ok(h.calls.indexOf("live-render") < h.calls.indexOf(archivePaths[0]));
});
test("shell readiness alone does not render incomplete Live data or start phase 2", async () => {
  const h = boot();
  h.shell.resolve(); await turn();
  const early = h.calls.includes("live-render") || archivePaths.some(p => h.calls.includes(p));
  h.live.resolve(); await h.done;
  assert.equal(early, false);
  assert.ok(h.calls.indexOf("live-render") < h.calls.indexOf(archivePaths[0]));
});
test("classic mode and Spotify callback retain the existing first tab and load each file once", async () => {
  for (const [ink,search,expected] of [[false,"","concerts"],[true,"?code=example","mirror"]]) {
    const h = boot({ ink, search });
    h.live.resolve(); h.shell.resolve(); await h.done;
    assert.ok(h.calls.includes("tab:" + expected));
    assert.deepEqual(h.calls.filter(x => livePaths.includes(x)), livePaths);
    assert.ok(h.calls.includes("archive-render"));
  }
});
test("failed Ink shell falls back to Classic and keeps Live reads", async () => {
  const h = boot();
  await turn();
  h.shell.reject(new Error("CSS failed"));
  h.live.resolve(); await h.done;
  assert.ok(h.calls.includes("classic-fallback"));
  assert.ok(h.calls.includes("tab:concerts"));
  assert.ok(h.calls.includes("live-render"));
  assert.deepEqual(h.calls.filter(x => livePaths.includes(x)), livePaths);
});
test("required Live failure stays an error; optional artwork failure still renders", async () => {
  for (const [path,required] of [[livePaths[0],true],[livePaths[4],false]]) {
    const h = boot({ failedPath: path });
    // The failed data can settle while the shell is still loading.
    h.live.resolve(); await turn(); h.shell.resolve(); await h.done;
    assert.equal(h.calls.includes("live-render"), !required);
    assert.equal(h.calls.includes("error:concerts"), required);
    assert.ok(h.calls.includes("archive-render"));
  }
});

// Opt-in controlled benchmark of the real init scheduling, not a claim about
// production latency. Shell = 300 ms, each concurrent Live read = 650 ms.
if (process.env.LM_BOOT_BENCH === "1") {
  test("controlled boot benchmark", async () => {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const h = boot({ shellDelay: 300, dataDelay: 650 });
      await h.done;
      assert.ok(h.calls.includes("live-render"));
      times.push(Math.round(performance.now() - h.start));
    }
    console.log("Controlled boot ms:", times.join(", "), "median:", times.sort((a,b)=>a-b)[2]);
  });
}
