import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const start = app.indexOf("function renderSelfPanel()"), end = app.indexOf("// LDE.6c:", start);
assert.ok(start >= 0 && end > start);
const source = app.slice(start, end).replace(/\bimport\("/g, 'localImport("');
const turn = () => new Promise(resolve => setImmediate(resolve));

// Run the real Self render/segment functions against an isolated synthetic
// DOM. The module and similarity reader are stubs, never a real Vault call.
function setup({ active = false, selected = "discover", mode = "lde", delay = false, delayInk = false } = {}) {
  let data = null, release, releaseInk;
  const loads = [], imports = [], mounts = [], reads = [];
  function node(html = "", root = false) {
    let children = [], markup = html;
    return {
      get children() { return children; },
      get innerHTML() { return markup; },
      set innerHTML(value) { markup = value; this.replaceChildren(); },
      get textContent() { return markup; },
      set textContent(value) { this.innerHTML = value; },
      get isConnected() { return root || !!this.parentElement?.isConnected; },
      parentElement: null,
      hidden: false,
      id: html.match(/id="([^"]+)"/)?.[1],
      dataset: { selfView: html.match(/data-self-view="([^"]+)"/)?.[1] },
      classList: { contains: cls => cls === "active" && active },
      removeChild(n) { children = children.filter(x => x !== n); n.parentElement = null; },
      appendChild(n) { n.parentElement?.removeChild(n); children.push(n); n.parentElement = this; },
      replaceChildren(...n) { for (const x of [...children]) this.removeChild(x); for (const x of n) this.appendChild(x); },
      querySelector(selector) {
        if (!selector.startsWith("#")) return null;
        return children.find(n => n.id === selector.slice(1)) ||
          children.map(n => n.querySelector(selector)).find(Boolean) || null;
      },
      querySelectorAll(selector) { return selector === ":scope > .ink-self-view" ? children : []; },
    };
  }
  const panel = node("", true);
  const module = { renderMusicDiscover(host, ctx) {
    const current = ctx.listening();
    mounts.push({ host, current });
    host.textContent = current || "signed out";
    if (current) ctx.similarity();
  } };
  const ready = delay ? new Promise(resolve => { release = () => resolve(module); }) : Promise.resolve(module);
  const inkReady = delayInk ? new Promise(resolve => { releaseInk = resolve; }) : Promise.resolve();
  const ctx = vm.createContext({
    document: { getElementById: () => panel },
    inkShell: { selfSegment: () => selected, segmentsChanged() {} }, inkPreview: true, ldeMode: mode,
    selfData: () => data ? { identityData: {}, timeseriesData: { name: data } } : { identityData: null, timeseriesData: null },
    initIdentity() {}, el: node, esc: x => String(x), artistImages: new Map(), archiveConcerts: [],
    vaultStartFailed: false, listeningData: null, renderHero: (_, identity) => !!identity,
    selfWrappedRoot: null, selfHistoryRoot: null, mountSelfWrapped() {}, mountSelfHistory() {},
    computeListeningLife: () => ({ traces: [] }), selectEditorialMoments: () => [],
    renderEditorialMoments() {}, renderListeningLife() {}, renderIdentityExplore() {}, startSelfHistory() {},
    loadInk: () => { loads.push("ink"); return inkReady; },
    localImport(path) { imports.push(path); return ready; },
    inkContext: () => ({ listening: () => data, similarity: () => { reads.push(data); return Promise.resolve([]); } }),
    openInk() {}, console: { error() {} },
  });
  vm.runInContext(source, ctx);
  return { loads, imports, mounts, reads, release, releaseInk, panel,
    update(value) { data = value; vm.runInContext("renderSelfPanel()", ctx); },
    show(id, visible = true) { selected = id; active = visible; ctx.want = id; vm.runInContext("showInkSelf(want)", ctx); },
    host: () => vm.runInContext("inkSelfDiscoverRoot", ctx),
  };
}

test("remembered Discover makes no module or similarity reads while Self is hidden", async () => {
  const h = setup();
  h.update("first"); h.update("second"); h.update("latest");
  await turn();
  const hidden = [h.loads.length, h.imports.length, h.mounts.length, h.reads.length];
  if (process.env.LM_BOOT_BENCH === "1") console.log("Hidden Discover ink/import/mount/reader:", hidden.join("/"));
  assert.deepEqual(hidden, [0, 0, 0, 0]);
  assert.ok(h.host()?.isConnected);
  h.show("artists"); await turn();
  assert.equal(h.loads.length, 0);
  h.show("discover"); await turn();
  assert.deepEqual(h.reads, ["latest"]);
  assert.equal(h.mounts.length, 1);
  assert.equal(h.host().textContent, "latest");
});

test("repeated selection shares a pending import and leaving before it completes avoids a hidden mount", async () => {
  const h = setup({ delay: true, active: true });
  h.update("current"); h.show("discover"); h.show("discover");
  await turn();
  assert.equal(h.imports.length, 1);
  h.show("overview");
  h.release(); await turn();
  assert.deepEqual(h.mounts, []);
  assert.deepEqual(h.reads, []);
  h.show("discover"); await turn();
  assert.deepEqual(h.reads, ["current"]);
  assert.equal(h.mounts.length, 1);
});

test("leaving Self during the Ink router load avoids even importing Discover", async () => {
  const h = setup({ delayInk: true, active: true });
  h.update("current");
  assert.equal(h.loads.length, 1);
  h.show("discover", false);
  h.releaseInk();
  await turn();
  assert.deepEqual(h.imports, []);
  assert.deepEqual(h.mounts, []);
  h.show("discover");
  await turn();
  assert.deepEqual(h.reads, ["current"]);
});

test("a Vault refresh replaces the old discovery root so delayed mounts cannot show stale private data", async () => {
  const h = setup({ active: true, delay: true });
  h.update("old private");
  await turn();
  const old = h.host();
  h.update(null);
  await turn();
  assert.notEqual(h.host(), old);
  assert.equal(old.isConnected, false);
  h.release(); await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(h.mounts[0].host, h.host());
  assert.equal(h.host().textContent, "signed out");
  assert.deepEqual(h.reads, []);
});

test("sign-out while another tab is open drops old private Discover DOM without any hidden reload", async () => {
  const h = setup({ active: true });
  h.update("private"); await turn();
  const old = h.host();
  assert.equal(old.textContent, "private");
  h.show("discover", false);
  h.update(null);
  await turn();
  assert.equal(h.mounts.length, 1);
  assert.equal(old.isConnected, false);
  assert.notEqual(h.host().textContent, "private");
  h.show("discover");
  await turn();
  assert.equal(h.host().textContent, "signed out");
  assert.deepEqual(h.reads, ["private"]);
});

test("Discover remains unavailable in explicit Vault-off mode", async () => {
  const h = setup({ mode: "off", active: true });
  h.update(null); h.show("discover"); await turn();
  assert.equal(h.host(), null);
  assert.deepEqual(h.loads, []);
});
