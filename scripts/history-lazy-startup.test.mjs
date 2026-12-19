import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import vm from "node:vm";
import { mountListeningHistory as mountHistoryView } from "../js/listening-data/listening-history.js";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const app = read("js/app.js");
const bridge = read("js/listening-data/app-bridge.js");
const extract = (source, start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
};
const turn = () => new Promise(resolve => setImmediate(resolve));

test("the early vault bridge loads the History module only at mount", async () => {
  assert.doesNotMatch(bridge, /^import\s+.*\sfrom\s+["']\.\/listening-history\.js["'];/m);
  const source = extract(bridge, "export " + (bridge.includes("export async function mountListeningHistory(") ? "async " : "") + "function mountListeningHistory(", "/**\n * Self's Wrapped")
    .replace(/^export /m, "").replace(/import\("\.\/listening-history\.js"\)/g, "importHistory()");
  let resolve;
  const moduleReady = new Promise(r => { resolve = r; });
  const calls = [], client = {}, auth = {}, api = {};
  const root = { ownerDocument: { baseURI: "https://example.test/" } };
  const options = { el() {}, esc() {}, artworkFor() {}, coverFor() {}, playSong() {} };
  const context = vm.createContext({ ownerClient: () => client, ownerAuth: () => auth,
    importHistory: () => { calls.push("import"); return moduleReady; }, root, options });
  vm.runInContext(source, context);
  assert.deepEqual(calls, []);
  const pending = vm.runInContext("mountListeningHistory(root, options)", context);
  assert.deepEqual(calls, ["import"]);
  resolve({ mountListeningHistory(node, args) { calls.push({ node, args }); return api; } });
  assert.equal(await pending, api);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].node, root);
  assert.deepEqual({ ...calls[1].args }, { ...options, client, auth, base: root.ownerDocument.baseURI });
});

// Execute the real Self render, segment switching, History mount and recent
// plays reader with synthetic DOM, RPC and artwork data. No live network.
function setup({ ink = true, mode = "lde", selected = "overview", active = false, signedIn = true, delay = false } = {}) {
  const reads = [], mounts = [], imports = [], rpc = [], authListeners = [];
  let release;
  const artworkReady = delay ? new Promise(resolve => { release = resolve; }) : Promise.resolve({});
  function node(html = "") {
    let children = [], markup = html;
    return {
      get children() { return children; },
      get innerHTML() { return markup; },
      set innerHTML(value) { markup = value; children = []; },
      dataset: { selfView: html.match(/data-self-view="([^"]+)"/)?.[1] },
      classList: { contains: cls => cls === "active" && active },
      isConnected: true,
      appendChild(n) { children.push(n); },
      replaceChildren(...n) { children = n; },
      querySelector() { return null; },
      querySelectorAll(selector) { return selector === ":scope > .ink-self-view" ? children : []; },
      addEventListener() {},
      contains: () => false,
    };
  }
  const panel = node(), auth = {
    isSignedIn: () => signedIn,
    onChange(fn) { authListeners.push(fn); return () => {}; },
  };
  const client = {
    async history(query) { rpc.push(query); return { items: [], next_cursor: null }; },
  };
  const sources = [
    extract(app, "function renderSelfPanel()", "// Ink & Strata: Self in four views"),
    extract(app, "let inkSelfHas", "// LDE.7: Wrapped"),
  ].join("\n").replace(/\bimport\("/g, 'localImport("');
  const ctx = vm.createContext({
    localImport: async path => {
      imports.push(path);
      if (path.includes("app-bridge")) return {
        mountListeningHistory(root, args) {
          mounts.push(root);
          return mountHistoryView(root, { ...args, client, auth, doc: null,
            base: "https://example.test/", timezone: "Europe/Amsterdam" });
        },
      };
      return { findAlbumArtwork() {}, findArtwork() {} };
    },
    document: { getElementById: () => panel },
    inkShell: ink ? { selfSegment: () => selected, segmentsChanged() {} } : null,
    inkPreview: ink, ldeMode: mode,
    selfData: () => ({ identityData: null, timeseriesData: null }),
    initIdentity() {}, el: node, esc: x => String(x), artistImages: new Map(), archiveConcerts: [],
    vaultStartFailed: false, listeningData: null, renderHero: () => false,
    selfWrappedRoot: null, mountSelfWrapped() {}, playSong() {}, localHistoryArtwork() {},
    loadHistoryArtwork() { reads.push("history-artwork.json"); return artworkReady; },
  });
  vm.runInContext(sources, ctx);
  return { reads, mounts, imports, rpc, panel,
    render: () => vm.runInContext("renderSelfPanel()", ctx),
    show(id, visible = true) { selected = id; active = visible; ctx.want = id; vm.runInContext("showInkSelf(want)", ctx); },
    root: () => vm.runInContext("selfHistoryRoot", ctx),
    release: () => release?.({}),
    signIn() { signedIn = true; authListeners.forEach(fn => fn()); },
  };
}

test("Ink skips hidden history even with the History segment remembered; first visit loads once", async () => {
  const h = setup({ selected: "history" });
  h.render(); await turn();
  const before = [h.mounts.length, h.reads.length, h.rpc.length];
  if (process.env.LM_BOOT_BENCH === "1") console.log("Hidden history mounts/artwork/RPC:", before.join("/"));
  assert.deepEqual(before, [0, 0, 0]);
  assert.ok(h.root(), "keep the segment's persistent root");
  h.show("history"); await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(h.reads.length, 1);
  assert.equal(h.rpc.length, 1);
  assert.equal(h.rpc[0].limit, 8);
  assert.equal(h.mounts[0], h.root());
  h.show("overview"); h.render(); h.show("history"); await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(h.rpc.length, 1);
  assert.equal(h.mounts[0], h.root());
});

test("Ink overview doesn't load History; repeated selection and re-render share the pending mount", async () => {
  const h = setup({ active: true, delay: true });
  h.render(); await turn();
  assert.deepEqual(h.reads, []);
  h.show("history"); h.show("history"); h.render();
  assert.equal(h.reads.length, 1);
  assert.equal(h.mounts.length, 0);
  h.release(); await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(h.rpc.length, 1);
});

test("entering History before the archive arrives mounts when Self is rendered", async () => {
  const h = setup();
  h.show("history"); await turn();
  assert.equal(h.mounts.length, 0);
  h.render(); await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(h.rpc.length, 1);
});

test("Classic keeps eager History; off mode skips it; signed-out Ink makes no RPC until sign-in", async () => {
  const classic = setup({ ink: false });
  classic.render(); await turn();
  assert.equal(classic.mounts.length, 1);
  assert.equal(classic.rpc.length, 1);
  classic.render(); await turn();
  assert.equal(classic.mounts.length, 1);
  const off = setup({ mode: "off", active: true, selected: "history" });
  off.render(); off.show("history"); await turn();
  assert.equal(off.root(), null);
  assert.deepEqual(off.reads, []);
  const owner = setup({ signedIn: false, selected: "history", active: true });
  owner.render(); await turn();
  assert.equal(owner.mounts.length, 1);
  assert.deepEqual(owner.rpc, []);
  owner.signIn(); await turn();
  assert.equal(owner.rpc.length, 1);
});

if (process.env.LM_BOOT_BENCH === "1") {
  test("History view module source bytes removed from the eager bridge", () => {
    const eager = /^import\s+.*\sfrom\s+["']\.\/listening-history\.js["'];/m.test(bridge);
    const source = read("js/listening-data/listening-history.js");
    console.log("History view eager bytes:", eager ? Buffer.byteLength(source) : 0,
      "gzip:", eager ? gzipSync(source).length : 0, "(available on demand:", Buffer.byteLength(source), gzipSync(source).length, ")");
  });
}
