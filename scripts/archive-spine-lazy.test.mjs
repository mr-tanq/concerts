import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { buildArchiveView, filterConcerts, searchArchiveConcerts, venueKey } from "../js/archive-stats.js";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const extract = (start, end) => {
  const a = app.indexOf(start), b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return app.slice(a, b);
};
const source = [
  extract("function renderArchive(", "// The archive's headline"),
  extract("function renderExplore(", "// Command palette for the Archive."),
  extract("const TAB_TITLES =", "// A short, code-free message"),
].join("\n");

// Real archive refresh, search controls, timeline, entry rendering and tab
// switching. The DOM and photo preparation are synthetic (no browser,
// image requests or user data); count the actual entry-render calls.
function setup(ink = true) {
  const photos = [], tabChanges = [];
  function node(html = "") {
    let children = [], markup = html;
    const classes = new Set();
    return {
      id: html.match(/\bid="([^"]+)"/)?.[1],
      get children() { return children; },
      get html() { return markup; },
      set innerHTML(value) { markup = value; children = []; },
      classList: {
        contains: name => classes.has(name),
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      appendChild(n) { children.push(n); },
      querySelector: () => ({}), querySelectorAll: () => [],
      addEventListener() {}, setAttribute() {}, removeAttribute() {},
    };
  }
  const tabs = ["mirror", "realm", "concerts", "identity", "archive", "today", "story", "places"];
  const panels = Object.fromEntries(tabs.map(t => [t, node(`<section id="panel-${t}"></section>`)]));
  const find = (root, id) => root.id === id ? root : root.children.map(n => find(n, id)).find(Boolean);
  const document = {
    querySelector: () => null,
    getElementById: id => Object.values(panels).map(n => find(n,id)).find(Boolean),
  };
  const ctx = vm.createContext({
    document, window: { scrollTo() {} }, TABS: tabs.slice(0,5),
    inkShell: ink ? { tabChanged: t => tabChanges.push(t) } : null,
    pageChanged() {}, renderMirror() {}, stopMirrorPolling() {}, syncScheduleClock() {},
    plannedConcerts: [], deckQueue: [], archiveConcerts: [], archiveSubjectIndex: new Map(),
    archiveView: null, archiveSpineDirty: false, exploreFilter: { mode: "all", value: null },
    archiveExploreQuery: "", archiveLayout: "list", inkPreview: false,
    ARCHIVE_LAYOUTS: [{ id: "list", label: "Timeline", icon: "" }, { id: "grid", label: "Grid", icon: "" }],
    archiveLayoutInfo: id => ({ id, label: id, icon: "" }),
    buildArchiveView, filterConcerts, searchArchiveConcerts, venueKey,
    buildArchiveSubjectIndex: () => new Map(),
    dutchToday: () => "2026-12-19", openingStatement: () => node("<section>Overview</section>"),
    anniversaryLine: () => null, forgottenMemoryLine: () => null,
    el: node, esc: x => String(x ?? ""), yearOf: x => String(x).slice(0,4),
    fullDate: x => x, weekdayShort: () => "Sat", dayMonth: x => x,
    displayPlannedArtist: artist => artist, isFirstTimeSeeing: () => false,
    imageFor: () => null, setPhoto(_node, _image, c) { photos.push(c.id); },
  });
  vm.runInContext(source,ctx);
  const select = name => { ctx.tab = name; vm.runInContext("setActiveTab(tab)",ctx); };
  return {
    photos, panels, document, select,
    render(concerts) { ctx.archiveData = { concerts }; vm.runInContext("renderArchive(archiveData)",ctx); },
    query(text) { ctx.q = text; vm.runInContext("setArchiveQuery(q)",ctx); },
    filter(mode,value) { ctx.mode = mode; ctx.value = value; vm.runInContext("setArchiveFilter(mode,value)",ctx); },
    layout(id) { ctx.archiveLayout = id; vm.runInContext("renderExplore()",ctx); },
    count: () => ctx.archiveView?.overview.totalConcerts,
    rows: () => document.getElementById("spine-root")?.children.flatMap(spine => spine.children.flatMap(band => band.children)) || [],
    markup: () => document.getElementById("spine-root")?.children.map(n=>n.html).join(""),
  };
}
const fixture = [
  { id: "old", artist: "Alpha", date: "2019-01-01", city: "City", venue: "Hall" },
  { id: "new", artist: "Beta", date: "2026-01-01", city: "City", venue: "Hall" },
];
const many = Array.from({length:350},(_,i)=>({id:"night-"+i,artist:"Synthetic "+i,date:"2026-01-"+String(i%28+1).padStart(2,"0"),city:"City",venue:"Hall"}));

test("hidden Archive keeps its data but creates no timeline entries before the first visit", () => {
  const h = setup();
  h.select("today"); h.render(many);
  if (process.env.LM_ARCHIVE_BENCH === "1") console.log("Hidden timeline entry creations:", h.photos.length, "of", many.length);
  assert.equal(h.count(),350,"data model ready for Today/Story");
  assert.equal(h.photos.length,0);
  assert.ok(h.document.getElementById("explore-root"),"search shell remains mounted");
  h.select("archive");
  assert.equal(h.photos.length,350);
  assert.equal(h.rows().length,350);
  h.select("today"); h.select("archive");
  assert.equal(h.photos.length,350,"unchanged timeline isn't rebuilt on revisiting");
});

test("hidden refreshes are coalesced; the next visit renders the latest archive and current filter", () => {
  const h = setup();
  h.select("archive"); h.render(fixture);
  h.filter("year","2026");
  assert.equal(h.photos.at(-1),"new");
  const before = h.photos.length;
  h.select("today");
  h.render(fixture);
  h.render([fixture[0],{...fixture[1],id:"newest"}]);
  assert.equal(h.count(),2);
  assert.equal(h.photos.length,before);
  h.select("archive");
  assert.deepEqual(h.photos.slice(before),["newest"]);
  assert.match(h.markup(), /2026 · 1 show/);
});

test("opening Archive before the phase-two data arrives renders immediately when it arrives", () => {
  const h = setup();
  h.select("archive");
  assert.equal(h.photos.length,0);
  h.render(fixture);
  assert.deepEqual(h.photos,["new","old"]);
  h.render([]);
  assert.match(h.markup(), /Nothing here/);
});

test("visible search and layouts render immediately; Classic also skips hidden entries", () => {
  const h = setup(false);
  h.select("concerts"); h.render(fixture);
  assert.deepEqual(h.photos,[]);
  h.select("archive");
  assert.deepEqual(h.photos,["new","old"]);
  h.query("Alpha");
  assert.equal(h.photos.at(-1),"old");
  assert.match(h.markup(), /1 show found/);
  const count = h.photos.length;
  h.layout("grid");
  assert.equal(h.photos.length,count+1);
  assert.match(h.markup(), /spine is-grid/);
});
