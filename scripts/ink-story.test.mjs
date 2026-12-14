// Story, Discover and the artifacts of Listening Mirror 2.0: the pure models,
// on synthetic data only (no personal listening, no network).
import test from "node:test";
import assert from "node:assert/strict";

const { chaptersOf, linerNotes, timeMachine, ridgeGeometry, storyWeeks, storyMonths, countryMoves, weekOf } = await import("../js/ink/story-model.js");
const { landscapePoints } = await import("../js/ink/story-ui.js");
const { livedCities, parseTrackId, CITY_COORDS } = await import("../js/ink/story-routes.js");
const { yearListening, yearLived } = await import("../js/ink/artifacts.js");
const { closeToYou, lapsed, topArtists } = await import("../js/ink/discover.js");
const { posterLineup, routeAttrs } = await import("../js/ink/ui.js");

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Every Sunday from `from` (inclusive) to `to`. */
function sundays(from, to) {
  const out = [];
  let t = Date.parse(`${weekOf(from)}T00:00:00Z`);
  if (iso(t) < from) t += 7 * DAY;
  for (; t <= Date.parse(`${to}T00:00:00Z`); t += 7 * DAY) out.push(iso(t));
  return out;
}
/** A timeseries where each artist plays `n` a week over [from, to); `gaps` are weeks no source confirms. */
function series(spec, { gaps = [] } = {}) {
  const all = new Set();
  const artists = {};
  for (const [name, from, to, n] of spec) {
    const a = artists[name.toLowerCase()] ||= { name, weeks: {} };
    for (const w of sundays(from, to)) { if (w >= to) continue; a.weeks[w] = (a.weeks[w] || 0) + n; all.add(w); }
  }
  for (const g of gaps) { all.delete(g); for (const a of Object.values(artists)) delete a.weeks[g]; }
  return { meta: { weekStarts: [...all].sort() }, artists };
}
const night = (id, date, artist, venue, city, country) => ({ id, date, artist, venue, city, country, supportingArtists: [] });
const seenOf = (c) => [c.artist, ...(c.supportingArtists || [])];

// ------------------------------------------------------------------ chapters
test("chapters: lived years before listening, a cut where who you play changes, a move to another country", () => {
  const ts = series([["Alpha", "2010-01-01", "2013-01-01", 10], ["Beta", "2013-01-01", "2016-01-01", 10]]);
  const archive = [
    night("n1", "2006-05-01", "Gamma", "Club A", "Athens", "Greece"),
    night("n2", "2011-05-01", "Alpha", "Club A", "Athens", "Greece"),
    night("n3", "2013-05-01", "Beta", "Hall B", "Utrecht", "Netherlands"),
    night("n4", "2015-05-01", "Alpha", "Hall B", "Utrecht", "Netherlands"),
  ];
  const ch = chaptersOf({ ts, archive, seenOf, today: "2015-12-31" });
  assert.deepEqual(ch.map((c) => [c.kind, c.start.slice(0, 4)]), [["lived", "2006"], ["listened", "2010"], ["listened", "2013"]]);
  assert.equal(ch[0].title, "Before the record: Athens");
  assert.equal(ch[1].title, "The Alpha chapter");
  assert.equal(ch[2].title, "The Beta chapter");
  // The first listened chapter is where the record begins: no "first heard".
  assert.deepEqual(ch[1].newArtists, []);
  assert.deepEqual(ch[2].newArtists.map((a) => a.name), ["Beta"]);
  // Seen live for the first time, once per artist, in the chapter of the night.
  assert.deepEqual(ch[2].firstLive.map((x) => x.name), ["Beta"]);
  assert.deepEqual(ch[1].firstLive.map((x) => x.name), ["Alpha"]);
  assert.equal(ch.at(-1).end, "2016-01-01");
  assert.deepEqual(countryMoves(archive, "2015-12-31").map((m) => [m.from, m.to, m.date]), [["Greece", "Netherlands", "2013-05-01"]]);
});

test("chapters: an owner's name wins over the data's title, which is kept for a reset", () => {
  const ts = series([["Alpha", "2010-01-01", "2012-01-01", 5]]);
  const [ch] = chaptersOf({ ts, archive: [], seenOf, today: "2011-12-31", names: { 2010: "Night trains" } });
  assert.equal(ch.title, "Night trains");
  assert.equal(ch.autoTitle, "The Alpha chapter");
  assert.equal(ch.renamed, true);
});

test("chapters: a year with no confirmed weeks stays unknown, and its own chapter says so", () => {
  const gaps = sundays("2012-01-01", "2012-12-31");
  const ts = series([["Alpha", "2010-01-01", "2015-01-01", 5]], { gaps });
  const ch = chaptersOf({ ts, archive: [], seenOf, today: "2014-12-31" });
  const unknown = ch.find((c) => c.kind === "unknown");
  assert.ok(unknown, "an unknown chapter");
  assert.equal(unknown.start, "2012-01-01");
  assert.equal(unknown.title, "Unrecorded time");
  assert.equal(unknown.plays, 0);
  assert.match(linerNotes(unknown).join(" "), /No source confirms these weeks/);
});

test("liner notes are built from the chapter's facts only", () => {
  const ts = series([["Alpha", "2010-01-01", "2012-01-01", 10], ["Beta", "2010-01-01", "2012-01-01", 4]]);
  const archive = [night("n1", "2010-06-01", "Alpha", "Club A", "Athens", "Greece"), night("n2", "2011-06-01", "Beta", "Club B", "Athens", "Greece")];
  const [ch] = chaptersOf({ ts, archive, seenOf, today: "2011-12-31" });
  const notes = linerNotes(ch);
  assert.match(notes[0], /^January 2010 to December 2011: 2 years\.$/);
  assert.equal(notes[1], `${ch.plays.toLocaleString("en-GB")} plays recorded.`);
  assert.match(notes[2], /^Alpha led, with Beta close behind\.$/);
  assert.match(notes.join(" "), /2 nights out in Athens: the first, Alpha at Club A; the last, Beta at Club B\./);
});

// ------------------------------------------------------------------ the Landscape
test("landscape: unknown weeks are a gap, never zero; years before listening are lived ground; unread listening is not drawn", () => {
  const gap = sundays("2011-03-01", "2011-03-31");
  const ts = series([["Alpha", "2011-01-01", "2011-06-01", 3]], { gaps: gap });
  const months = storyMonths(storyWeeks(ts).weeks);
  const march = months.find((m) => m.month === "2011-03");
  assert.equal(march.known, false);
  const archive = [night("n0", "2010-11-01", "Gamma", "Club A", "Athens", "Greece")];
  const { points } = landscapePoints({ ts, archive, today: "2011-05-31" });
  const kinds = Object.fromEntries(points.map((p) => [p.id, p.kind]));
  assert.equal(kinds["2010-11"], "lived");
  assert.equal(kinds["2011-03"], "unknown");
  assert.equal(kinds["2011-02"], "listened");
  const g = ridgeGeometry(points);
  // The ridge breaks at the unknown month: two runs, and no point for March.
  assert.equal(g.runs.length, 2);
  assert.ok(g.runs.flat().every((p) => points[p.i].known));
  const unread = landscapePoints({ ts: null, archive, today: "2011-05-31" }).points;
  assert.ok(unread.every((p) => p.kind === "unread" && !p.known));
});

// ------------------------------------------------------------------ Time Machine
test("time machine: played, quiet, unknown and before the record; same week in other years; nights within three days", () => {
  const gaps = sundays("2012-05-10", "2012-05-20");
  const ts = series([["Alpha", "2010-01-01", "2013-01-01", 4]], { gaps });
  // A confirmed silent week: listed, no plays.
  const silentWeek = weekOf("2011-05-14");
  delete ts.artists.alpha.weeks[silentWeek];
  const archive = [night("n1", "2010-05-15", "Alpha", "Club A", "Athens", "Greece"), night("n2", "2011-05-12", "Beta", "Club B", "Athens", "Greece")];
  const tm = timeMachine({ ts, archive, date: "2010-05-14", chapters: [], today: "2012-12-31" });
  assert.equal(tm.state, "played");
  assert.equal(tm.plays, 4);
  assert.deepEqual(tm.nights.map((c) => c.id), ["n1"]);
  assert.deepEqual(tm.sameDays.map((c) => c.id), ["n2"]);
  assert.equal(timeMachine({ ts, archive, date: "2011-05-14", chapters: [], today: "2012-12-31" }).state, "silent");
  assert.equal(timeMachine({ ts, archive, date: "2012-05-14", chapters: [], today: "2012-12-31" }).state, "unknown");
  assert.equal(timeMachine({ ts, archive, date: "2009-05-14", chapters: [], today: "2012-12-31" }).state, "before");
  assert.equal(timeMachine({ ts: null, archive, date: "2010-05-14", chapters: [], today: "2012-12-31" }).state, "no-listening");
  const other = Object.fromEntries(tm.otherYears.map((r) => [r.year, r]));
  assert.equal(other["2011"].known, true);
  assert.equal(other["2011"].plays, 0);
  assert.equal(other["2012"].known, false);
});

// ------------------------------------------------------------------ atlas, track, artifacts
test("lived atlas: cities with their venues, placed only with known coordinates, joined in the order of first visits", () => {
  const archive = [
    night("a", "2005-01-01", "X", "Club A", "Athens", "Greece"),
    night("b", "2019-01-01", "X", "Hall B", "Utrecht", "NL"),
    night("c", "2019-02-01", "X", "Hall B", "Utrecht", "Netherlands"),
    night("d", "2020-01-01", "X", "Somewhere", "Nowhere", "Atlantis"),
    night("e", "2021-01-01", "X", "Club A", "Athens", "Greece"),
  ];
  const { cities, route } = livedCities(archive);
  const utrecht = cities.find((c) => c.city === "Utrecht");
  assert.equal(utrecht.n, 2, "NL and Netherlands are one country");
  assert.deepEqual(utrecht.at, CITY_COORDS["Utrecht|Netherlands"]);
  assert.equal(cities.find((c) => c.city === "Nowhere").at, null);
  assert.deepEqual(route.map(([a, b]) => `${a.split("|")[0]}>${b.split("|")[0]}`), ["Athens>Utrecht", "Utrecht>Nowhere"]);
});

test("track address: artist|title, both required; the router keeps it intact", () => {
  assert.deepEqual(parseTrackId("Mono|Ashes in the Air"), { artist: "Mono", title: "Ashes in the Air" });
  assert.deepEqual(parseTrackId("A|B|C"), { artist: "A", title: "B|C" });
  for (const bad of ["Mono", "|x", "x|"]) assert.equal(parseTrackId(bad), null);
  assert.match(routeAttrs("track", "Mono|Ashes"), /href="#\/track\/Mono%7CAshes"/);
});

test("year: listened from the weekly series (unknown weeks left out), lived from the Archive with first times", () => {
  const gaps = sundays("2011-02-01", "2011-02-28");
  const ts = series([["Alpha", "2010-01-01", "2012-01-01", 2], ["Beta", "2011-06-01", "2012-01-01", 5]], { gaps });
  const L = yearListening(ts, "2011");
  assert.equal(L.knownWeeks, L.weeks - gaps.length);
  assert.deepEqual(L.top.map((a) => a.name), ["Beta", "Alpha"]);
  assert.deepEqual(L.firstHeard.map((a) => a.name), ["Beta"]);
  assert.equal(yearListening(ts, "2010").firstHeard.length, 0, "nothing is first heard in the year the record starts");
  assert.equal(yearListening(ts, "2009").before, true);
  const archive = [night("1", "2010-03-01", "Alpha", "A", "Athens", "Greece"), night("2", "2011-03-01", "Alpha", "B", "Athens", "Greece"), night("3", "2011-04-01", "Beta", "B", "Athens", "Greece")];
  const V = yearLived(archive, seenOf, "2011");
  assert.equal(V.nights.length, 2);
  assert.deepEqual(V.firstLive.map((x) => x.name), ["Beta"]);
  assert.deepEqual(V.venues, [["B", 2]]);
});

// ------------------------------------------------------------------ Discover
test("discover: related artists of your top artists that you barely play; artists you used to play", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const U = (n) => `0000000${n}-0000-4000-8000-000000000000`.slice(-36);
  const ts = series([["Alpha", "2015-01-01", "2016-01-01", 10], ["Beta", "2024-01-01", "2026-01-01", 8], ["Gamma", "2025-01-01", "2025-02-01", 1]]);
  const entries = [{ seed: "Beta", seedId: U(1), source: "listenbrainz", state: "ok", fetchedAt: new Date(now - DAY).toISOString(),
    edges: [{ artist: "Gamma", source: "listenbrainz", sourceArtistId: U(2) }, { artist: "Alpha", source: "listenbrainz", sourceArtistId: U(3) }, { artist: "Delta", source: "listenbrainz", sourceArtistId: U(4) }] }];
  assert.deepEqual(topArtists(ts, 2).map((a) => a.name), ["Beta", "Alpha"]);
  const close = closeToYou(ts, entries, { seeds: 2, now });
  // Alpha is one of your top artists; Gamma (4 plays) and Delta (none) are close to Beta.
  assert.deepEqual(close.map((r) => [r.name, r.plays, r.via]), [["Gamma", 4, ["Beta"]], ["Delta", 0, ["Beta"]]]);
  // An old cache entry is not used.
  assert.deepEqual(closeToYou(ts, entries, { seeds: 2, now: now + 40 * DAY }), []);
  assert.deepEqual(lapsed(ts, "2026-01-01", { minPlays: 100 }).map((a) => a.name), ["Alpha"]);
});

test("poster lineup: three type sizes by plays, with a legend that states the thresholds", () => {
  const html = posterLineup([{ key: "a", name: "A", plays: 90 }, { key: "b", name: "B", plays: 40 }, { key: "c", name: "C", plays: 5 }, { key: "d", name: "D", plays: 0 }]);
  assert.match(html, /ink-poster__name t1"[^>]*>A/);
  assert.match(html, /ink-poster__name t2"[^>]*>B/);
  assert.match(html, /ink-poster__name t3"[^>]*>C/);
  assert.doesNotMatch(html, />D</);
  assert.match(html, /largest from 60, middle from 30/);
  assert.equal(posterLineup([]), "");
});
