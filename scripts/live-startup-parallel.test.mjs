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
function boot({ ink = true, search = "", failedPath = "", shellDelay, dataDelay, mode = "off" } = {}) {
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
    document: doc, location: { search }, URLSearchParams, inkShellOn: ink, inkShell: null, ldeMode: mode,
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

// Owner mode never renders archived listening stats. The public concert
// archive must not wait on the two legacy diagnostics files.
const legacyPaths = ["data/identity.json", "data/listening-timeseries.json"];
test("owner boot skips both snapshots; rollback and shadow keep their original reads", async () => {
  for (const mode of ["lde", "off", "shadow"]) {
    const h = boot({ mode });
    h.shell.resolve(); h.live.resolve(); await h.done;
    const paths = h.calls.filter(x => archivePaths.includes(x));
    if (process.env.LM_BOOT_BENCH === "1") console.log(mode, "phase 2:", paths.length, "legacy:", paths.filter(x => legacyPaths.includes(x)).length);
    assert.deepEqual(paths, mode === "lde" ? archivePaths.filter(p => !legacyPaths.includes(p)) : archivePaths);
    assert.ok(h.calls.includes("archive-render"));
    assert.deepEqual(h.errors, []);
  }
});

function comparisonHarness(mode = "lde") {
  const calls = [], snapshots = [], first = deferred(), second = deferred();
  let fail = false;
  const controller = { setSnapshot(...args) { snapshots.push(args); } };
  const ctx = vm.createContext({ ldeMode: mode, listeningData: controller,
    loadJSON(path) {
      calls.push(path);
      if (fail) return Promise.reject(Error("offline"));
      return path === legacyPaths[0] ? first.promise : second.promise;
    } });
  const a = app.indexOf("let comparisonSnapshotRead");
  const b = app.indexOf("let exploreFilter", a);
  assert.ok(a >= 0 && b > a, "comparison snapshot loader exists");
  vm.runInContext(app.slice(a, b), ctx);
  return { calls, snapshots, first, second, fail: () => { fail = true; }, recover: () => { fail = false; },
    load: () => vm.runInContext("loadComparisonSnapshot()", ctx) };
}
test("comparison fetches each snapshot once on demand; waits for both and caches success", async () => {
  const h = comparisonHarness();
  assert.deepEqual(h.calls, []);
  const a = h.load(), b = h.load();
  assert.deepEqual(h.calls, legacyPaths);
  h.first.resolve({ meta: {} }); await turn();
  assert.equal(h.snapshots.length, 0);
  h.second.resolve({ artists: {} });
  await Promise.all([a, b]);
  await h.load();
  assert.deepEqual(h.calls, legacyPaths);
  assert.deepEqual(h.snapshots, [[{ meta: {} }, { artists: {} }]]);
});
test("failed comparison can retry; diagnostic modes don't request files again", async () => {
  const h = comparisonHarness();
  h.fail();
  await assert.rejects(h.load(), /offline/);
  assert.equal(h.snapshots.length, 0);
  h.recover(); h.first.resolve({ meta: {} }); h.second.resolve({ artists: {} });
  await h.load();
  assert.deepEqual(h.calls, [...legacyPaths, ...legacyPaths]);
  assert.equal(h.snapshots.length, 1);
  for (const mode of ["off", "shadow"]) {
    const diagnostic = comparisonHarness(mode);
    await diagnostic.load();
    assert.deepEqual(diagnostic.calls, []);
  }
});

// Exercise the real settings click handler without a browser or owner data.
function reportHarness() {
  const settings = readFileSync(new URL("../js/listening-data/vault-settings.js", import.meta.url), "utf8");
  const source = settings.slice(settings.indexOf("export function mountVaultSettings"), settings.indexOf("const VERDICT"))
    .replace(/^export /, "").replaceAll("import.meta.url", '"https://example.test/"');
  const pending = deferred(), renders = [], calls = [];
  pending.promise.catch(() => {});
  let epoch = 0, signedIn = true;
  const button = { isConnected: true, disabled: false, addEventListener(_type, fn) { this.click = fn; } };
  const host = { isConnected: true, textContent: "" }, status = {};
  const box = { isConnected: true, appendChild() {}, querySelectorAll: () => [],
    querySelector(selector) {
      return selector === '[data-act="report"]' ? button : selector === "[data-report]" ? host : selector === "[data-status]" ? status : null;
    } };
  const data = { mode: "lde", qualityNotes: [], report: {},
    auth: { isSignedIn: () => signedIn, epoch: () => epoch, onChange: () => () => {} } };
  const ctx = vm.createContext({ box, data, el: () => ({}), esc: x => x, STATE_TEXT: {},
    loadComparisonSnapshot() { calls.push("load"); return pending.promise; },
    renderReport(node, report) { renders.push({ node, report }); } });
  vm.runInContext(source + "\nmountVaultSettings(box, {el, esc, data, loadComparisonSnapshot});", ctx);
  return { calls, renders, button, host, pending, data, signOut() { epoch++; signedIn = false; } };
}
test("settings comparison waits for snapshots and never renders after session changes", async () => {
  for (const signOut of [false, true]) {
    const h = reportHarness();
    assert.deepEqual(h.calls, []);
    const click = h.button.click({ currentTarget: h.button });
    assert.deepEqual(h.calls, ["load"]);
    assert.equal(h.button.disabled, true);
    assert.equal(h.renders.length, 0);
    if (signOut) h.signOut();
    h.pending.resolve(); await click;
    assert.equal(h.renders.length, signOut ? 0 : 1);
    assert.equal(h.button.disabled, false);
  }
});
test("settings reports a failed snapshot read without showing a stale report", async () => {
  const h = reportHarness();
  const click = h.button.click({ currentTarget: h.button });
  // The rejection is consumed by the click handler.
  h.pending.reject(Error("offline")); await click;
  assert.equal(h.renders.length, 0);
  assert.match(h.host.textContent, /try again/i);
  assert.equal(h.button.disabled, false);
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
