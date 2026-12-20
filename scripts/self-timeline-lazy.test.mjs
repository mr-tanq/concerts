import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const extract = (source, start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
};

// The real Self render and segment switch, with synthetic data and DOM.
function setup({ ink = true, active = false, selected = "overview", source = app, compute = null } = {}) {
  const calls = [], drawn = [];
  let data = null;
  function node(html = "") {
    let children = [], markup = html;
    return {
      get children() { return children; },
      get innerHTML() { return markup; },
      set innerHTML(value) { markup = value; children = []; },
      id: html.match(/id="([^"]+)"/)?.[1],
      dataset: { selfView: html.match(/data-self-view="([^"]+)"/)?.[1] },
      classList: { contains: cls => cls === "active" && active },
      appendChild(n) { children.push(n); },
      replaceChildren(...n) { children = n; },
      querySelector(selector) {
        if (!selector.startsWith("#")) return null;
        return children.find(n => n.id === selector.slice(1)) ||
          children.map(n => n.querySelector(selector)).find(Boolean) || null;
      },
      querySelectorAll(selector) { return selector === ":scope > .ink-self-view" ? children : []; },
    };
  }
  const panel = node(), archive = [];
  const ctx = vm.createContext({
    document: { getElementById: () => panel },
    inkShell: ink ? { selfSegment: () => selected, segmentsChanged() {} } : null,
    inkPreview: ink, ldeMode: "lde", selfData: () => data || { identityData: null, timeseriesData: null },
    initIdentity() {}, el: node, esc: x => String(x), artistImages: new Map(), archiveConcerts: archive,
    vaultStartFailed: false, listeningData: null, renderHero: (_, identity) => !!identity,
    selfWrappedRoot: null, selfHistoryRoot: null, mountSelfWrapped() {}, mountSelfHistory() {},
    computeListeningLife(timeseries, concerts, options) {
      calls.push(timeseries);
      return compute ? compute(timeseries, concerts, options) : { traces: [timeseries], storyWeek: "week" };
    },
    selectEditorialMoments: traces => traces,
    renderEditorialMoments(root, items) { drawn.push(["moments", items]); root.innerHTML = "moments"; },
    renderListeningLife(root, life) { drawn.push(["life", life.traces]); root.innerHTML = "timeline"; },
    renderIdentityExplore() {}, startSelfHistory() {}, renderInkSelfDiscover() {},
  });
  vm.runInContext(extract(source, "function renderSelfPanel()", "// Music discovery, from the listening"), ctx);
  return {
    calls, drawn, panel,
    update(value) { data = value; vm.runInContext("renderSelfPanel()", ctx); },
    show(id, visible = true) { selected = id; active = visible; ctx.want = id; vm.runInContext("showInkSelf(want)", ctx); },
  };
}

const sample = name => ({ identityData: { name }, timeseriesData: { name } });

test("hidden Ink Timeline skips computation and rendering until Overview opens, using only the latest data", () => {
  const h = setup();
  const first = sample("first"), latest = sample("latest");
  h.update(first);
  h.update(latest);
  h.show("artists");
  assert.deepEqual(h.calls, [], "no full history calculation before Overview is visible");
  assert.deepEqual(h.drawn, []);
  h.show("overview");
  assert.deepEqual(h.calls, [latest.timeseriesData]);
  assert.deepEqual(h.drawn.map(([type]) => type), ["moments", "life"]);
  assert.equal(h.panel.querySelector("#self-life-root").innerHTML, "timeline");
  h.show("artists"); h.show("overview"); h.show("overview");
  assert.equal(h.calls.length, 1, "an unchanged Overview is not redrawn on every switch");
});

test("Overview renders immediately when open; entering it before the vault data arrives works", () => {
  const h = setup({ active: true });
  h.show("overview");
  h.update({ identityData: {}, timeseriesData: null });
  assert.equal(h.calls.length, 0);
  h.update(sample("first"));
  h.update(sample("updated"));
  assert.deepEqual(h.calls.map(x => x.name), ["first", "updated"]);
  assert.equal(h.drawn.length, 4);
});

test("a hidden remembered Overview waits for the Self tab; History and Artists stay independent", () => {
  const h = setup({ selected: "history" });
  h.update(sample("private"));
  h.show("history");
  h.show("overview", false);
  assert.equal(h.calls.length, 0);
  h.show("overview");
  assert.equal(h.calls.length, 1);
});

test("sign-out invalidates pending and drawn private Timeline data", () => {
  const h = setup();
  h.update(sample("old private"));
  h.update(null);
  h.show("overview");
  assert.equal(h.calls.length, 0);
  assert.equal(h.panel.querySelector("#self-life-root"), null);
  h.update(sample("current private"));
  assert.equal(h.calls.length, 1);
  assert.ok(h.panel.querySelector("#self-life-root"));
  h.show("artists");
  h.update(null);
  h.show("overview");
  assert.equal(h.calls.length, 1);
  assert.equal(h.panel.querySelector("#self-life-root"), null);
  assert.equal(h.panel.querySelector("#self-moments-root"), null);
});

test("Classic keeps immediate Timeline rendering even outside Self", () => {
  const h = setup({ ink: false });
  h.update(sample("classic"));
  assert.equal(h.calls.length, 1);
  assert.equal(h.drawn.length, 2);
});
