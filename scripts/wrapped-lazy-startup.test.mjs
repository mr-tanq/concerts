import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import vm from "node:vm";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const app = read("js/app.js");
const bridge = read("js/listening-data/app-bridge.js");
const wrappedPaths = ["js/listening-data/wrapped.js", "js/listening-data/wrapped-model.js"];
const extract = (source, start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
};

test("the early vault bridge no longer statically imports the Wrapped view/model", () => {
  // The privacy guard separately ensures these two modules have no other
  // importers in the browser app. Count the original eager module edge.
  const eager = /^import\s+.*\sfrom\s+["']\.\/wrapped\.js["'];/m.test(bridge);
  assert.equal(eager, false);
  assert.match(bridge, /await import\(["']\.\/wrapped\.js["']\)/);
  assert.match(read(wrappedPaths[0]), /from "\.\/wrapped-model\.js"/);
});

test("lazy bridge passes the same owner auth, client and view options and returns the view API", async () => {
  const calls = [];
  let release;
  const moduleReady = new Promise(resolve => { release = resolve; });
  const api = { state: { phase: "ready" }, open() {} };
  const client = {}, auth = {};
  const root = { ownerDocument: { baseURI: "https://example.test/" } };
  const options = { el() {}, esc() {}, artworkFor() {}, coverFor() {}, songFor() {},
    playSong() {}, countryFor() {}, home: "GR", live() {} };
  const view = (node, args) => { calls.push({ node, args }); return api; };
  const source = extract(bridge, "export " + (bridge.includes("export async function mountWrapped(") ? "async " : "") + "function mountWrapped(", "const MIN_REFRESH_MS")
    .replace(/^export /m, "").replace(/import\("\.\/wrapped\.js"\)/g, "importWrapped()");
  const ctx = vm.createContext({ ownerClient: () => client, ownerAuth: () => auth,
    importWrapped: () => { calls.push("import"); return moduleReady; }, mountWrappedView: view, root, options });
  vm.runInContext(source, ctx);
  assert.deepEqual(calls, []);
  const pending = vm.runInContext("mountWrapped(root, options)", ctx);
  const started = calls.slice();
  release({ mountWrapped: view });
  const returned = await pending;
  assert.deepEqual(started, ["import"]);
  assert.equal(returned, api);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].node, root);
  assert.deepEqual({ ...calls[1].args }, { ...options, client, auth, base: root.ownerDocument.baseURI });
});

// Execute the real Self render and Ink entry point, with fake DOM and a
// controllable bridge. No user data, network requests or real Vault calls.
function setup({ ink = true, mode = "lde", fail = false } = {}) {
  const mounts = [], opened = [], imports = [], history = [];
  const node = () => ({ children: [], appendChild(n) { this.children.push(n); }, innerHTML: "" });
  const panel = node();
  const api = { state: { phase: "ready" }, open(year) { opened.push(year); } };
  const localImport = async path => {
    imports.push(path);
    if (path.includes("app-bridge")) return { mountWrapped: async (root, opts) => {
      mounts.push({ root, opts });
      if (fail) throw new Error("module blocked");
      return api;
    } };
    return {};
  };
  const source = [
    extract(app, "function renderSelfPanel()", "// Ink & Strata: Self in four views"),
    extract(app, "let selfWrappedRoot = null;", "// The Year in Record's encore:"),
    extract(app, "async function inkOpenWrapped(", "let inkModule = null;")
  ].join("\n").replace(/\bimport\("/g, 'localImport("');
  const ctx = vm.createContext({
    localImport, document: { getElementById: () => panel, createElement: node },
    inkShell: ink ? {} : null, inkPreview: ink, ldeMode: mode,
    selfData: () => ({ identityData: null, timeseriesData: null }),
    initIdentity() {}, el: node, esc: x => x, artistImages: new Map(), archiveConcerts: [],
    vaultStartFailed: false, listeningData: null, renderHero: () => false,
    mountSelfHistory: () => history.push("history"), arrangeInkSelf() {},
    historyArtwork: null, loadHistoryArtwork: async () => null, localHistoryArtwork() {},
    wrappedLiveData() {}, playSong() {}, setTimeout,
  });
  vm.runInContext(source, ctx);
  return {
    render: () => vm.runInContext("renderSelfPanel()", ctx),
    ready: () => vm.runInContext("selfWrappedReady", ctx),
    open(year) { ctx.year = year; return vm.runInContext("inkOpenWrapped(year)", ctx); },
    mounts, opened, imports, history, panel
  };
}
test("Ink skips invisible Wrapped at Self render, then mounts once when Story opens a year", async () => {
  const h = setup();
  h.render(); const initiallyImported = h.imports.slice();
  await h.ready();
  assert.equal(await h.open("2025"), true);
  h.render();
  assert.equal(await h.open("all"), true);
  assert.deepEqual(initiallyImported, []);
  assert.equal(h.mounts.length, 1);
  assert.deepEqual(h.opened, [2025, "all"]);
  assert.equal(h.history.length, 2);
});
test("Classic keeps Wrapped in Self and vault-off never mounts it", async () => {
  const classic = setup({ ink: false });
  classic.render(); await classic.ready();
  assert.equal(classic.mounts.length, 1);
  assert.ok(classic.panel.children.includes(classic.mounts[0].root));
  classic.render(); await classic.ready();
  assert.equal(classic.mounts.length, 1);
  const off = setup({ mode: "off" });
  off.render();
  assert.equal(await off.open("2025"), false);
  assert.deepEqual(off.imports, []);
});
test("a failed lazy Wrapped mount does not claim that the Story player opened", async () => {
  const h = setup({ fail: true });
  h.render();
  assert.equal(await h.open("2025"), false);
  assert.deepEqual(h.opened, []);
});

// Actual repository source size (not a network/device timing estimate).
// Optional offline measurement of the two modules on the eager path.
if (process.env.LM_BOOT_BENCH === "1") {
  test("Wrapped boot module byte measurement", () => {
    const eager = /^import\s+.*\sfrom\s+["']\.\/wrapped\.js["'];/m.test(bridge);
    const files = wrappedPaths.map(read);
    const raw = files.reduce((n, s) => n + Buffer.byteLength(s), 0);
    const gzip = files.reduce((n, s) => n + gzipSync(s).length, 0);
    console.log("Wrapped eager modules:", eager ? files.length : 0, "raw bytes:", eager ? raw : 0, "gzip bytes:", eager ? gzip : 0,
      "(available on demand:", files.length, raw, gzip, ")");
  });
}
