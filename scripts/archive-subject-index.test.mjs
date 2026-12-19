import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { actuallySeenArtistsOf } from "../js/archive-stats.js";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const extract = (start, end) => {
  const a = app.indexOf(start), b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return app.slice(a, b);
};

// The original matcher is the oracle: a reviewed lineup counts only the
// artists seen, but the concert's own headliner/festival subject also counts.
// Stable date ordering preserves the original archive order on same-day ties.
const normalizeKey = s => (s || "").toLowerCase().normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
function reference(concerts, c) {
  const key = normalizeKey(c.festivalName || c.artist);
  return concerts.filter(x =>
    actuallySeenArtistsOf(x).some(n => normalizeKey(n) === key)
    || normalizeKey(x.festivalName || x.artist) === key)
    .sort((a,b) => String(a.date).localeCompare(String(b.date)));
}

// Run the real archive refresh and the subject/marker functions. The rest of
// the archive rendering is stubbed so the counter isolates subject matching,
// not unrelated overview calculations or browser DOM work.
function harness() {
  let scans = 0;
  const root = { innerHTML: "", appendChild() {} };
  const ctx = vm.createContext({
    archiveConcerts: [], archiveView: null, archiveSubjectIndex: new Map(),
    archiveData: null, probe: null, deckQueue: [],
    document: { querySelector: () => null, getElementById: () => root },
    normalizeKey, actuallySeenArtistsOf(c) { scans++; return actuallySeenArtistsOf(c); },
    buildArchiveView: () => ({}), dutchToday: () => "2026-12-19", openingStatement: () => ({}),
    anniversaryLine: () => null, forgottenMemoryLine: () => null, el: html => ({ html }),
    renderExplore() {}, esc: x => String(x), spell: x => String(x),
  });
  const a = app.indexOf("const ORDINALS =");
  const b = app.indexOf("// Ink & Strata: a night opens", a);
  assert.ok(a >= 0 && b > a);
  vm.runInContext(extract("function renderArchive(", "// The archive's headline") + "\n" + app.slice(a,b), ctx);
  return {
    render(concerts) { ctx.archiveData = { concerts }; vm.runInContext("renderArchive(archiveData)", ctx); },
    matches(c) { ctx.probe = c; return Array.from(vm.runInContext("concertsForSubject(probe)", ctx)); },
    first(c) { ctx.probe = c; return vm.runInContext("isFirstTimeSeeing(probe)", ctx); },
    statement(c) { ctx.probe = c; return vm.runInContext("timesSeenStatement(probe)", ctx); },
    scans: () => scans,
  };
}

const shows = [
  { id: "late-band", artist: "Bánd", date: "2026-06-01" },
  { id: "festival-later", artist: "Unrelated billing", festivalName: "Festival", isFestival: true, date: "2025-07-01", seenArtists: [] },
  { id: "tie-two", artist: "Other", date: "2020-05-01", seenArtists: ["BAND", " Bánd "] },
  { id: "tie-one", artist: "Band", date: "2020-05-01", seenArtists: [] },
  { id: "missed", artist: "Main", date: "2017-01-01", lineup: ["Main", "Band"], seenArtists: [] },
  { id: "festival-earlier", artist: "Different billing", festivalName: "Féstival", isFestival: true, date: "2021-07-01", lineup: ["Headliner", "Band"] },
  { id: "missed-headliner", artist: "Solo", date: "2019-01-01", seenArtists: [] },
  { id: "support", artist: "Host", date: "2018-01-01", supportingArtists: ["Support"] },
  { id: "support-headliner", artist: "Support", date: "2022-01-01", seenArtists: ["Support"] },
];

test("indexed matches and first-time markers preserve the old subject semantics", () => {
  const h = harness();
  const ids = shows.map(x => x.id);
  h.render(shows);
  for (const c of [...shows, { id: "absent", artist: "Unknown" }, { id: "tie-one", artist: "Band" }]) {
    const expected = reference(shows, c);
    assert.deepEqual(h.matches(c).map(x => x.id), expected.map(x => x.id));
    assert.equal(h.first(c), expected.length > 0 && expected[0].id === c.id);
  }
  assert.deepEqual(shows.map(x => x.id), ids, "source order is untouched");
  assert.deepEqual(h.matches(shows[0]).map(x => x.id), ["tie-two", "tie-one", "festival-earlier", "late-band"]);
  assert.match(h.statement(shows[0]), /fourth of 4 times/);
  assert.equal(h.first(shows[2]), true, "entry uses its own subject, not a support artist");
  assert.deepEqual(h.matches(shows[1]).map(x=>x.id), ["festival-earlier","festival-later"]);
});

test("archive refresh rebuilds the subject index after attendance edits, additions and reordering", () => {
  const h = harness();
  h.render(shows);
  const updated = [
    { ...shows[4], seenArtists: ["Main", "Band"] },
    ...shows.filter(c => c.id !== "missed").reverse(),
    { id: "new", artist: "Band", date: "2027-01-01" }
  ];
  h.render(updated);
  for (const c of updated) {
    const expected = reference(updated,c);
    assert.deepEqual(h.matches(c).map(x=>x.id), expected.map(x=>x.id));
    assert.equal(h.first(c), expected[0]?.id === c.id);
  }
  assert.equal(h.matches(shows[0])[0].id, "missed");
  assert.equal(h.matches(shows[0]).at(-1).id, "new");
  h.render([]);
  assert.deepEqual(h.matches(shows[0]), []);
  assert.equal(h.first(shows[0]), false);
});

const synthetic = Array.from({ length: 350 }, (_, i) => ({
  id: "show-" + i, artist: "Artist " + (i % 190), date: "20" + String(10+i%17) + "-01-" + String(1+i%28).padStart(2,"0"),
  lineup: ["Artist " + (i % 190), "Support " + (i % 61), "Support " + (i % 17)],
}));
function measure() {
  const h = harness(), start = performance.now();
  h.render(synthetic);
  const markers = synthetic.map(c => h.first(c));
  return { scans: h.scans(), elapsed: performance.now() - start, markers };
}

test("all 350 timeline markers share one scan per archive refresh", () => {
  const result = measure();
  if (process.env.LM_ARCHIVE_BENCH === "1") {
    const samples = Array.from({length: 5}, measure);
    const sorted = samples.map(s => s.elapsed).sort((a,b)=>a-b);
    console.log("Subject scans:", result.scans, "350 nights; median ms:", sorted[2].toFixed(2));
  }
  assert.deepEqual(result.markers, synthetic.map(c => reference(synthetic,c)[0]?.id === c.id));
  assert.equal(result.scans, synthetic.length, "each lineup is examined once, not once per timeline row");
});
