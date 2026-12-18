// Listening Mirror 2.0, Core Experience (Ink & Strata preview): router,
// preview flag, artist identity, the Echo, the Strata, Unfinished Business,
// Related, the Setlist You Lived, night moments and the Morning After photo.
// Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { readInkPreview, writeInkPreview, applyInkPreviewFromHash, parseRoute, routeHash, INK_PREVIEW_KEY } from "../js/ink/preview.js";
import { createRouter } from "../js/ink/router.js";
import { artistKey, artistKeys, resolveArtist, sameArtist, seriesFor, countFor, lookupBy } from "../js/ink/artist-identity.js";
import { echoFor, echoSentence, weekOfNight, oneSourceCovers, echoGeometry, echoLabel, echoVisible, echoTable, renderEcho, ECHO } from "../js/ink/echo.js";
import { strataModel, strataGeometry } from "../js/ink/strata.js";
import { upcomingFor, unfinishedBusiness, listeningRanks } from "../js/ink/unfinished.js";
import { relatedFor } from "../js/ink/related.js";
import { titleKey, livedMarks, trustedSetlists, historyCompleteBefore, historyCompleteAround, livedSummary, livedCounts, livedSongCredits, readLived } from "../js/ink/setlist-lived.js";
import { nightMoment } from "../js/ink/night-page.js";
import { nightPhotoPath, fitScale } from "../js/ink/night-photo.js";
import { scheduleRows, scheduleMarkup } from "../js/concert-schedule.js";

// ---------------------------------------------------------------- helpers
const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const addW = (w, n) => iso(Date.parse(`${w}T00:00:00Z`) + n * 7 * DAY);
function memStorage() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }

/** A vault-shaped timeseries: weeks from `first` for `count` Sundays, one source covering all of it. */
function vault(artists, { first = "2019-01-06", count = 260, spans = null, unconfirmed = [] } = {}) {
  const weekStarts = Array.from({ length: count }, (_, i) => addW(first, i));
  const end = addW(first, count);
  return {
    meta: { source: "lde", weekStarts, unconfirmedWeekStarts: unconfirmed, artistsComplete: true, backfillComplete: true,
      sourceSpans: spans || [{ source: "lastfm_export", from: `${first}T12:00:00.000Z`, to: `${end}T12:00:00.000Z` }] },
    artists,
  };
}
const weeks = (pairs) => Object.fromEntries(pairs);

// ---------------------------------------------------------------- preview flag and addresses
test("the preview is off by default, set by Settings or once by #ink=on/off, and removed from the address", () => {
  const st = memStorage();
  assert.equal(readInkPreview(st), false);
  assert.equal(writeInkPreview(true, st), true);
  assert.equal(st.getItem(INK_PREVIEW_KEY), "on");
  assert.equal(writeInkPreview(false, st), false);
  const calls = [];
  const loc = { hash: "#ink=on", pathname: "/concerts/", search: "?a=1" };
  assert.equal(applyInkPreviewFromHash(loc, { state: { x: 1 }, replaceState: (...a) => calls.push(a) }, st), true);
  assert.deepEqual(calls[0], [{ x: 1 }, "", "/concerts/?a=1"]);
  assert.equal(applyInkPreviewFromHash({ hash: "#/artist/mono", pathname: "/", search: "" }, { replaceState: () => assert.fail() }, st), true);
  assert.equal(readInkPreview({ getItem: () => { throw new Error("blocked"); } }), false);
});

test("only the known page kinds are recognised; keys round-trip through the address", () => {
  assert.deepEqual(parseRoute("#/artist/mono"), { kind: "artist", id: "mono" });
  assert.deepEqual(parseRoute(routeHash({ kind: "artist", id: "sólstafir" })), { kind: "artist", id: "sólstafir" });
  assert.deepEqual(parseRoute(routeHash({ kind: "night", id: "archived-x/y" })), { kind: "night", id: "archived-x/y" });
  for (const bad of ["", "#", "#/stage/x", "#/artist/", "#/artist/a/b", "#lde=on", "#/artist/%E0%A4%A", `#/artist/${"x".repeat(201)}`]) assert.equal(parseRoute(bad), null, bad);
  for (const kind of ["chapter", "time", "venue", "track", "atlas", "year", "book", "passport", "discover"]) assert.deepEqual(parseRoute(routeHash({ kind, id: "a|b c" })), { kind, id: "a|b c" });
  assert.throws(() => routeHash({ kind: "stage", id: "x" }));
});

// ---------------------------------------------------------------- router
function fakeEnv() {
  const backStack = [];   // back-nav's overlay stack, newest last
  const history = { state: null, entries: ["/app/"], replaceState(state, _t, url) { this.state = state; this.entries[this.entries.length - 1] = url; } };
  const overlayOpened = (close) => {
    const token = { close };
    backStack.push(token);
    history.entries.push(history.entries.at(-1));
    return () => { const i = backStack.indexOf(token); if (i >= 0) { backStack.splice(i, 1); history.entries.pop(); } };
  };
  // Pressing the phone's Back button: back-nav pops the newest overlay and calls its close.
  const pressBack = () => { const top = backStack.pop(); history.entries.pop(); top?.close(); };
  const kids = [];
  const root = { hidden: true, scrollTop: 0, append: (n) => { kids.push(n); n.parent = root; }, get children() { return kids; } };
  const mk = (label) => {
    const n = { label, querySelector: () => null, remove() { const i = kids.indexOf(n); if (i >= 0) kids.splice(i, 1); }, replaceWith(o) { const i = kids.indexOf(n); if (i >= 0) kids[i] = o; } };
    return n;
  };
  return { backStack, history, overlayOpened, pressBack, root, kids, mk };
}

test("each page is one Back step on back-nav, with its address; Back shows the previous page as it was", () => {
  const env = fakeEnv();
  const disposed = [];
  const shown = [];
  const router = createRouter({
    root: env.root, overlayOpened: env.overlayOpened, history: env.history, onShown: (s) => shown.push(s),
    location: { pathname: "/app/", search: "" }, doc: null,
    render: (route) => ({ node: env.mk(`${route.kind}:${route.id}`), title: route.id, dispose: () => disposed.push(route.id) }),
  });
  router.open({ kind: "artist", id: "mono" });
  assert.equal(env.root.hidden, false);
  assert.deepEqual(env.history.entries, ["/app/", "/app/#/artist/mono"]);
  env.root.scrollTop = 420;
  router.open({ kind: "night", id: "n1" });
  assert.deepEqual(env.kids.map((n) => n.label), ["night:n1"]);
  assert.equal(env.backStack.length, 2);
  assert.equal(router.open({ kind: "night", id: "n1" }).route.id, "n1", "the same page twice is one page");
  assert.equal(env.backStack.length, 2);
  env.pressBack();
  assert.deepEqual(env.kids.map((n) => n.label), ["artist:mono"]);
  assert.equal(env.root.scrollTop, 420, "scroll position restored");
  assert.deepEqual(disposed, ["n1"]);
  router.back();                      // the page's own back button
  assert.equal(env.backStack.length, 0);
  assert.deepEqual(env.history.entries, ["/app/"]);
  assert.equal(env.root.hidden, true);
  assert.deepEqual(shown, [true, false]);
});

test("close-all releases every step; replace keeps one step and changes the address", () => {
  const env = fakeEnv();
  const router = createRouter({ root: env.root, overlayOpened: env.overlayOpened, history: env.history, location: { pathname: "/", search: "" }, doc: null,
    render: (route) => ({ node: env.mk(route.id) }) });
  router.open({ kind: "artist", id: "a" });
  router.open({ kind: "artist", id: "b" });
  router.replace({ kind: "night", id: "c" });
  assert.equal(env.backStack.length, 2);
  assert.equal(env.history.entries.at(-1), "/#/night/c");
  assert.deepEqual(router.current(), { kind: "night", id: "c" });
  router.closeAll();
  assert.equal(env.backStack.length, 0);
  assert.equal(router.depth(), 0);
  assert.equal(env.root.hidden, true);
});

// ---------------------------------------------------------------- artist identity
test("one artist key: manual alias or exact key only — never a fuzzy merge", () => {
  assert.equal(artistKey("  Sólstafir "), "solstafir");
  assert.deepEqual(resolveArtist("Gonzales"), { key: "chilly gonzales", keys: ["chilly gonzales", "gonzales"] });
  assert.equal(sameArtist("Gonzales", "CHILLY GONZALES"), true);
  assert.equal(sameArtist("The National", "National"), false, "a leading article is not stripped");
  assert.equal(sameArtist("Muse", "Museum"), false);
  assert.equal(sameArtist("Mono", "Monolord"), false);
  assert.equal(sameArtist("Gonzales", "Chilly Gonzales Trio"), false, "alias groups are exact");
  assert.deepEqual(artistKeys(""), []);
  assert.equal(resolveArtist(null), null);
});

test("an artist's series merges only its alias group; counts and lookups use every key", () => {
  const ts = vault({
    "chilly gonzales": { name: "Chilly Gonzales", weeks: weeks([["2019-01-06", 2]]), firstSources: ["spotify_extended"] },
    "gonzales": { name: "Gonzales", weeks: weeks([["2019-01-06", 3], ["2019-01-13", 5]]), firstSources: ["lastfm_export"] },
    "gonzales trio": { name: "Gonzales Trio", weeks: weeks([["2019-01-06", 99]]) },
  });
  const s = seriesFor(ts, "Chilly Gonzales");
  assert.deepEqual(s.weeks, { "2019-01-06": 5, "2019-01-13": 5 });
  assert.deepEqual(s.firstSources.sort(), ["lastfm_export", "spotify_extended"]);
  assert.equal(seriesFor(ts, "Nobody"), null);
  assert.equal(countFor({ "gonzales": 7, "chilly gonzales": 1 }, "Gonzales"), 8);
  assert.equal(countFor({ "x": 1 }, "Gonzales"), null);
  assert.equal(lookupBy(new Map([["gonzales", "photo.jpg"]]), "Chilly Gonzales"), "photo.jpg");
});

// ---------------------------------------------------------------- the Echo
const NIGHT = "2021-06-16";            // a Wednesday; its week starts Sunday 2021-06-13
test("the night's week is the Sunday on or before it", () => {
  assert.equal(weekOfNight(NIGHT), "2021-06-13");
  assert.equal(weekOfNight("2021-06-13"), "2021-06-13");
  assert.equal(weekOfNight("nope"), null);
});

function echoCase({ before = 1, after = 1, history = {}, today = "2022-06-01", role, ...o } = {}) {
  const w = {};
  for (let i = 1; i <= 52; i++) w[addW("2021-06-13", -i)] = before;
  for (let i = 1; i <= 20; i++) w[addW("2021-06-13", i)] = after;
  Object.assign(w, history);
  const ts = vault({ a: { name: "A", weeks: w } }, o);
  return echoFor(ts, ts.artists.a, NIGHT, { today, role });
}

test("Echo windows are always equal: N before and N after, the night's week in neither", () => {
  const e = echoCase({ before: 1, after: 3 });
  assert.equal(e.state, "ready");
  assert.equal(e.n, 8);
  assert.equal(e.before.length, 8);
  assert.equal(e.after.length, 8);
  assert.equal(e.before.at(-1).week, "2021-06-06");
  assert.equal(e.after[0].week, "2021-06-20");
  assert.equal(e.night.week, "2021-06-13");
  assert.equal(e.provisional, false);
  // Three weeks after the night: 3 ↔ 3, flagged "so far" — never 8 before with 3 after.
  const early = echoCase({ before: 1, after: 3, today: "2021-07-12" });
  assert.equal(early.state, "ready");
  assert.equal(early.n, 3);
  assert.equal(early.before.length, 3);
  assert.equal(early.after.length, 3);
  assert.equal(early.provisional, true);
  assert.match(echoSentence(early), /so far/);
  // Before two weeks have passed: nothing yet, and when it will appear.
  const none = echoCase({ today: "2021-06-24" });
  assert.equal(none.state, "pending");
  assert.equal(none.readyFrom, "2021-07-04");
});

test("incomplete coverage shows recorded plays only, never a classified Echo", () => {
  // A week inside the before-window that no source covers and has no plays.
  const gapTs = vault({ a: { name: "A", weeks: weeks([["2021-07-04", 9]]) } });
  gapTs.meta.weekStarts = gapTs.meta.weekStarts.filter((w) => w !== "2021-05-23");
  assert.equal(echoFor(gapTs, gapTs.artists.a, NIGHT, { today: "2022-01-01" }).reason, "gap");
  // Unconfirmed weeks: 0 plays there is unknown, not silence.
  const unc = echoCase({ before: 0, after: 4, unconfirmed: ["2021-07-04"], history: { "2021-07-04": 0 } });
  assert.equal(unc.state, "recorded");
  assert.equal(unc.category, undefined);
  assert.equal(unc.baseline, undefined);
  assert.equal(unc.ratio, undefined);
  assert.equal(unc.quiet, undefined);
  assert.equal(unc.after.find((w) => w.week === "2021-07-04").known, false);
  assert.match(echoSentence(unc), /No recorded plays.*Coverage incomplete or unconfirmed/);
  // Two sources, the boundary inside the windows.
  const spans = [{ source: "lastfm_export", from: "2019-01-06T12:00:00.000Z", to: "2021-06-01T00:00:00.000Z" },
    { source: "spotify_extended", from: "2021-06-01T00:00:00.000Z", to: "2024-01-01T00:00:00.000Z" }];
  const split = echoCase({ before: 1, after: 6, spans });
  assert.equal(split.state, "recorded");
  assert.equal(split.reason, "source_boundary");
  assert.equal(echoLabel(split), "Recorded plays");
  assert.ok(echoVisible(split));
  assert.match(echoSentence(split), /8 recorded plays.*48 recorded plays/);
  assert.doesNotMatch(echoSentence(split), /×|because|rise|return|discovered|quieter/i);
  assert.equal(oneSourceCovers(spans, "2021-07-04", "2021-08-01"), true);
  assert.equal(oneSourceCovers([], "2021-07-04", "2021-08-01"), false);
  // The legacy snapshot is never read for concert features.
  assert.equal(echoFor({ meta: { weekStarts: ["2021-01-03"] }, artists: {} }, null, NIGHT, { today: "2022-01-01" }).reason, "no_vault");
});

test("observed-only Echo skips unknown pulses and never renders missing weeks as zero", () => {
  const all = echoCase({ before: 0, after: 3, spans: [],
    unconfirmed: Array.from({ length: 8 }, (_, i) => addW("2021-06-13", i - 8)) });
  assert.equal(all.state, "recorded");
  assert.equal(all.beforeTotal, 0);
  assert.equal(all.afterTotal, 24);
  assert.ok(all.before.every((w) => !w.known));
  assert.ok(echoGeometry(all).pulses.filter((p) => p.side === "before").every((p) => !p.known));
  const doc = { createElement: () => ({ append() {}, innerHTML: "" }),
    createElementNS: () => ({ setAttribute() {}, innerHTML: "" }) };
  let svg;
  doc.createElementNS = () => (svg = { setAttribute() {}, innerHTML: "" });
  renderEcho(doc, all);
  assert.equal((svg.innerHTML.match(/ink-echo__pulse--after/g) || []).length, 8);
  assert.doesNotMatch(svg.innerHTML, /ink-echo__zero|ink-echo__band|ink-echo__pulse--before/);
  const table = echoTable(doc, all);
  assert.match(table.innerHTML, /Recorded plays/);
  assert.equal((table.innerHTML.match(/<td>Unknown<\/td>/g) || []).length, 8);
  const empty = echoCase({ before: 0, after: 0, spans: [] });
  assert.equal(empty.state, "insufficient");
  assert.equal(echoSentence(empty), null);
  const recent = echoCase({ before: 0, after: 2, spans: [], today: "2021-07-12" });
  assert.equal(recent.state, "recorded");
  assert.equal(recent.n, 3);
  assert.match(echoSentence(recent), /so far/);
  const earlier = vault({ a: { name: "Synthetic artist", weeks: { "2021-06-20": 4 } } },
    { first: "2021-06-06", spans: [] });
  assert.equal(echoFor(earlier, earlier.artists.a, NIGHT, { today: "2022-01-01" }).state, "insufficient");
  const incomplete = vault({ a: { name: "Synthetic artist", weeks: { "2021-06-20": 4 } } }, { spans: [] });
  incomplete.meta.artistsComplete = false;
  assert.equal(echoFor(incomplete, incomplete.artists.a, NIGHT, { today: "2022-01-01" }).state, "insufficient");
});

test("Echo categories follow §9.2 with floors, and the wording never claims a cause", () => {
  const rise = echoCase({ before: 1, after: 3, history: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [addW("2021-06-13", 9 + i), 0])) });
  assert.equal(rise.category, "rise");
  assert.equal(rise.beforeTotal, 8);
  assert.equal(rise.afterTotal, 24);
  assert.equal(echoSentence(rise), "24 plays in the 8 weeks after: 3× the 8 weeks before.");
  const sustained = echoCase({ before: 1, after: 3 });
  assert.equal(sustained.category, "sustained", "weeks 9–13 after stayed at least twice the weekly rate before");
  const steady = echoCase({ before: 3, after: 3 });
  assert.equal(steady.category, "steady");
  const quieter = echoCase({ before: 4, after: 1 });
  assert.equal(quieter.category, "quieter");
  const floor = echoCase({ before: 0, after: 0, history: { [addW("2021-06-13", 2)]: 5 } });
  assert.equal(floor.category, "steady", "5 plays after from none: below the floor of 6");
  // A support act with no plays in the whole history before: discovered.
  const disc = echoCase({ before: 0, after: 1, role: "support" });
  assert.equal(disc.category, "discovered");
  assert.equal(echoSentence(disc), "No earlier plays recorded. 8 plays in the 8 weeks after.");
  // The same pattern for a headliner is a rise, not a discovery.
  assert.equal(echoCase({ before: 0, after: 1 }).category, "sustained");
  // Return: active years ago, quiet for two years, back after the night.
  const ret = echoCase({ before: 0, after: 1, first: "2016-01-03", count: 400, history: { "2017-01-01": 30, "2017-01-08": 20 } });
  assert.equal(ret.category, "return");
  const silent = echoCase({ before: 0, after: 0 });
  assert.equal(silent.quiet, true);
  assert.equal(echoSentence(silent), null);
  for (const e of [rise, sustained, steady, quieter, disc, ret]) assert.doesNotMatch(echoSentence(e), /because|thanks to|caused/i);
});

test("Echo geometry: a pulse's height is proportional to its plays; zero weeks are flat; the night is centred", () => {
  const e = echoCase({ before: 2, after: 4 });
  const g = echoGeometry(e, { width: 340, height: 120, pad: 10 });
  const b = g.pulses.find((p) => p.side === "before"), a = g.pulses.find((p) => p.side === "after");
  assert.ok(Math.abs(a.h / b.h - 2) < 1e-9);
  assert.ok(Math.abs(g.nightX - 170) < 1e-9);
  const z = echoGeometry(echoCase({ before: 0, after: 1 }));
  assert.ok(z.pulses.filter((p) => p.side === "before").every((p) => p.h === 0));
});

// ---------------------------------------------------------------- the Strata
test("the Strata starts at the first played week, breaks at unknown weeks, and heights follow plays", () => {
  const ts = vault({ a: { name: "A", weeks: weeks([["2019-03-03", 4], ["2019-03-10", 2], ["2019-03-24", 8]]) } }, { count: 20 });
  ts.meta.weekStarts = ts.meta.weekStarts.filter((w) => w !== "2019-03-17");   // unknown week
  const m = strataModel(ts, ts.artists.a, { nights: [{ id: "n", date: "2019-03-13" }, { id: "old", date: "2010-01-01" }] });
  assert.equal(m.firstWeek, "2019-03-03");
  assert.equal(m.total, 14);
  assert.equal(m.max, 8);
  assert.deepEqual(m.weeks.find((w) => w.week === "2019-03-17"), { week: "2019-03-17", plays: 0, known: false });
  assert.deepEqual(m.marks.map((x) => x.id), ["n"], "a night before the series has no mark");
  const g = strataGeometry(m, { width: 100, height: 100, top: 0, bottom: 0 });
  assert.equal(g.runs.length, 2, "the line breaks at the unknown week");
  assert.equal(g.y(8), 0);
  assert.equal(g.y(4), 50);
  assert.equal(g.y(0), 100);
  assert.equal(g.fills.length, 5);
  assert.equal(strataModel(ts, { name: "B", weeks: {} }), null, "no plays, no strata");
});

// ---------------------------------------------------------------- Unfinished Business
const CAT = (events) => ({ version: 1, events });
const ev = (o) => ({ source: "podiuminfo", sourceId: "1", date: "2027-02-01", endDate: "2027-02-01", venue: "Hall", city: "Utrecht", lineup: ["Wanted"], sourceUrl: "https://example.org/e", checkedAt: "2026-12-01T00:00:00Z", stale: false, ...o });

test("upcoming nights: planned first, then verified, fresh catalogue entries; exact identity only", () => {
  const planned = [{ id: "p1", artist: "Wanted", date: "2027-01-10", venue: "Club", city: "A", practical: { ticketBought: true } },
    { id: "p0", artist: "Wanted", date: "2026-01-01", venue: "Old", city: "A" }];
  const cat = CAT([ev({}), ev({ date: "2027-01-10", venue: "club" }), ev({ lineup: ["The Wanted"] }), ev({ stale: true, venue: "S" }),
    ev({ cancelled: true, venue: "C" }), ev({ sourceUrl: "http://example.org", venue: "H" }), ev({ lineup: ["Headliner", "Wanted"], venue: "Fest", date: "2027-03-01" }),
    ev({ lineup: ["Wanted (tribute)"], venue: "T" })]);
  const up = upcomingFor("Wanted", { planned, catalogue: cat, today: "2026-12-13" });
  assert.deepEqual(up.map((u) => [u.kind, u.date, u.venue]), [["planned", "2027-01-10", "Club"], ["catalogue", "2027-02-01", "Hall"], ["catalogue", "2027-03-01", "Fest"]]);
  assert.equal(up[0].ticketBought, true);
  assert.equal(up[2].headliner, false);
});

test("Unfinished Business: high in your listening, never seen, with a coming night", () => {
  const w = (n) => weeks([["2026-06-07", n]]);
  const ts = vault({ wanted: { name: "Wanted", weeks: w(500) }, seen: { name: "Seen", weeks: w(900) }, quiet: { name: "Quiet", weeks: w(3) },
    nogig: { name: "No Gig", weeks: w(700) } }, { first: "2026-01-04", count: 40 });
  const archive = [{ id: "a1", artist: "Seen", date: "2025-01-01" }];
  const cat = CAT([ev({}), ev({ lineup: ["Seen"], venue: "X" }), ev({ lineup: ["Quiet"], venue: "Y" })]);
  const list = unfinishedBusiness({ timeseries: ts, archive, seenOf: (c) => [c.artist], planned: [], catalogue: cat, today: "2026-12-13" });
  assert.deepEqual(list.map((a) => a.name), ["Wanted"]);
  assert.match(list[0].reason, /^#3 in your listening, all years/);
  assert.equal(unfinishedBusiness({ timeseries: { meta: {}, artists: {} }, archive, seenOf: () => [], catalogue: cat, today: "2026-12-13" }).length, 0);
  const ranks = listeningRanks(ts, "2026-12-13");
  assert.deepEqual(ranks.byAll.map((a) => a.name), ["Seen", "No Gig", "Wanted"], "below the floor of 10 plays: not ranked");
});

// ---------------------------------------------------------------- Related
test("Related: only fresh cache entries seeded by this artist, each with its real reason", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const mb = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const entries = [
    { source: "listenbrainz", seed: "Mono", seedId: mb(1), state: "ok", fetchedAt: "2026-12-01T00:00:00Z", edges: [
      { artist: "Envy", source: "listenbrainz", sourceArtistId: mb(2) }, { artist: "Mono", source: "listenbrainz", sourceArtistId: mb(3) }] },
    { source: "deezer", seed: "MONO", seedId: "7", state: "ok", fetchedAt: "2026-12-02T00:00:00Z", edges: [
      { artist: "Envy", source: "deezer", sourceArtistId: "8" }, { artist: "Pelican", source: "deezer", sourceArtistId: "9" }] },
    { source: "deezer", seed: "Mono", seedId: "7", state: "ok", fetchedAt: "2026-10-01T00:00:00Z", edges: [{ artist: "Stale", source: "deezer", sourceArtistId: "10" }] },
    { source: "deezer", seed: "Monolord", seedId: "11", state: "ok", fetchedAt: "2026-12-02T00:00:00Z", edges: [{ artist: "Other", source: "deezer", sourceArtistId: "12" }] },
    { source: "deezer", seed: "Mono", seedId: "bad", state: "ok", fetchedAt: "2026-12-02T00:00:00Z", edges: [] },
  ];
  const ts = vault({ pelican: { name: "Pelican", weeks: weeks([["2019-01-06", 12]]) } });
  const rel = relatedFor("Mono", entries, ts, { now });
  assert.deepEqual(rel.map((r) => r.name), ["Envy", "Pelican"]);
  assert.equal(rel[0].reason, "Related on Deezer and ListenBrainz · not in your listening yet");
  assert.equal(rel[1].reason, "Related on Deezer · you've played them 12 times");
  assert.deepEqual(relatedFor("Mono", null, ts), []);
});

// ---------------------------------------------------------------- the Setlist You Lived
test("song titles match only with certainty", () => {
  assert.equal(titleKey("Ashes in the Snow - Remastered 2011"), "ashes in the snow");
  assert.equal(titleKey("Ashes In The Snow (Live)"), "ashes in the snow");
  assert.equal(titleKey("Sólstafir & Me [Demo]"), "solstafir and me");
});

test("Setlist You Lived marks: before, none earlier in the WHOLE history, more since only after 4+ equal weeks", () => {
  const songs = ["Ashes in the Snow", "Halcyon", "Ely", "Moonlight", "Gerbera (Live)"];
  const reading = { available: true, history_complete: true, comparison_complete: true, weeks_after: 2, tracks: [
    { title: "Ashes in the Snow - Remastered", plays_before: 40, plays_window_before: 1, plays_after: 9 },
    { title: "Halcyon (Beautiful Days)", plays_before: 3, plays_window_before: 0, plays_after: 0 },
    { title: "Moonlight", plays_before: 0, plays_window_before: 0, plays_after: 5 },
    { title: "Gerbera", plays_before: 2, plays_window_before: 0, plays_after: 4 },
  ] };
  const m = livedMarks(songs, reading);
  assert.deepEqual(m.rows.map((r) => r.mark), ["before", "before", "none-before", "none-before", "before"]);
  assert.equal(m.rows.some((r) => r.moreSince), false, "the morning after: no 'played more since'");
  assert.deepEqual(m.summary, { before: 3, noneBefore: 2, unknownBefore: 0, moreSince: 0, moreRecorded: 0, comparisonUnknown: 5, weeksAfter: 2 });
  const later = livedMarks(songs, { ...reading, weeks_after: 6 });
  assert.deepEqual(later.rows.map((r) => r.moreSince), [true, false, false, true, true]);
  // "No earlier plays recorded" needs a complete history.
  assert.deepEqual(livedMarks(["Ely", "Moonlight"], { ...reading, history_complete: false }).rows.map((r) => r.mark), [null, null]);
  // A near match is uncertain: no mark at all.
  const near = livedMarks(["Halcyon"], { available: true, history_complete: true, weeks_after: 0, tracks: [{ title: "Halcyon Days Part II", plays_before: 0 }] });
  assert.equal(near.rows[0].mark, null);
  // No reading (the RPC awaits approval): the setlist without marks.
  const off = livedMarks(songs, null);
  assert.equal(off.available, false);
  assert.ok(off.rows.every((r) => r.mark === null && !r.moreSince));
});

test("only setlists the app already trusts: an artist you saw, the right night", () => {
  const c = { date: "2026-06-18", venue: "Patronaat", city: "Haarlem", country: "Netherlands" };
  const entry = { artists: {
    a: { artist: "Sólstafir", sets: [{ songs: ["x"] }], targetIdentity: JSON.stringify(["Sólstafir", c.date, c.venue, c.city, c.country]) },
    b: { artist: "Hulder", sets: [{ songs: ["y"] }], targetIdentity: JSON.stringify(["Hulder", "2026-06-19", c.venue, c.city, c.country]) },
    d: { artist: "Unseen", sets: [{ songs: ["z"] }] } } };
  assert.deepEqual(trustedSetlists(entry, c, ["Sólstafir", "Hulder"], artistKey).map((r) => r.artist), ["Sólstafir"]);
});

// ---------------------------------------------------------------- nights
test("a night's moment: before, today, the morning after, after", () => {
  const c = { date: "2026-12-13" };
  assert.equal(nightMoment({ kind: "planned", c }, "2026-12-10"), "before");
  assert.equal(nightMoment({ kind: "planned", c }, "2026-12-13"), "today");
  assert.equal(nightMoment({ kind: "planned", c: { date: "2026-12-12", endDate: "2026-12-14" } }, "2026-12-13"), "today");
  assert.equal(nightMoment({ kind: "planned", c }, "2026-12-14"), "morning");
  assert.equal(nightMoment({ kind: "archive", c }, "2026-12-14"), "after");
  assert.equal(nightMoment(null, "2026-12-14"), null);
});

test("the running order as data matches the sheet: announced times only, unknown ones null", () => {
  const c = { artist: "Main", date: "2026-12-13", supportingArtists: ["Opener"], schedule: { date: "2026-12-13", timeZone: "Europe/Amsterdam",
    doors: { time: "19:00" }, main: { name: "Main", time: "21:00" }, support: [], end: { time: null } } };
  const { rows } = scheduleRows(c);
  assert.deepEqual(rows.map((r) => [r.kind, r.time]), [["doors", "19:00"], ["support", null], ["main", "21:00"], ["end", null]]);
  const html = scheduleMarkup(c);
  assert.equal((html.match(/schedule-tba/g) || []).length, 2);
});

test("the Morning After photo: a new path each time, only under assets/nights/, scaled to fit", () => {
  assert.equal(nightPhotoPath("archived-x y/../z", 5), "assets/nights/archived-x-y-..-z-5.jpg");
  assert.match(nightPhotoPath("archived-podiuminfo-1", 1765000000000), /^assets\/nights\/[A-Za-z0-9._-]+\.jpg$/);
  assert.equal(fitScale(4000, 3000, 1800), 0.45);
  assert.equal(fitScale(800, 600, 1800), 1);
  const api = fs.readFileSync(new URL("../js/github-api.js", import.meta.url), "utf8");
  assert.match(api, /assets\\\/nights\\\//, "the binary writer refuses any other path");
});

// ---------------------------------------------------------------- the preview leaves the app as it was
test("with the preview off nothing of Ink & Strata loads: one tiny static import, the rest dynamic", () => {
  const app = fs.readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const staticInk = [...app.matchAll(/^import .* from "\.\/ink\/([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(staticInk, ["preview.js"]);
  assert.match(app, /import\("\.\/ink\/index\.js\?v=/);
  assert.doesNotMatch(html, /ink-strata\.css|ink-pages\.css/);
  const preview = fs.readFileSync(new URL("../js/ink/preview.js", import.meta.url), "utf8");
  assert.doesNotMatch(preview, /^import /m);
  // Every entry point is behind the setting.
  for (const door of ['inkDoor("Night page"', 'inkDoor("Artist Journey"', 'id="p-ink"', "if (inkShell) mountInkTicketSwap(stage, c);", "if (inkShell) arrangeInkSelf(selfPanel, hasIdentity);"]) assert.ok(app.includes(door), door);
  // Live › Discover exists only in the shell; Classic's switch keeps its three views.
  assert.match(app, /\$\{inkShell \? `<button data-v="discover"/);
  assert.match(app, /else if \(view === "discover" && inkShell\) renderInkLiveDiscover\(body\);/);
  assert.match(app, /openArtistPage: inkPreview \?/);
});

test("Ink pages never mention Last.fm outside details, and never recolour photos", () => {
  for (const f of ["artist-page.js", "night-page.js", "unfinished-island.js", "ui.js"]) {
    const src = fs.readFileSync(new URL(`../js/ink/${f}`, import.meta.url), "utf8");
    const mentions = src.split("\n").filter((l) => /Last\.fm/.test(l));
    for (const l of mentions) assert.match(l, /SOURCE_LABEL|lastfm_export/, `${f}: ${l.trim()}`);
  }
  const css = fs.readFileSync(new URL("../css/ink-pages.css", import.meta.url), "utf8");
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /img[^{]*\{[^}]*filter/, "no filter on photos");
});

test("Setlist You Lived: whole prior history from one declared source; truncated readings never claim 'no earlier plays'", () => {
  const ts = (spans, weekStarts = ["2010-01-03", "2010-01-10", "2024-03-03"]) => ({ meta: { weekStarts, sourceSpans: spans } });
  const all = [{ source: "lastfm_export", from: "2009-12-27T12:00:00Z", to: "2026-12-06T12:00:00Z" }];
  assert.equal(historyCompleteBefore(ts(all), "2024-03-06"), true);
  assert.equal(historyCompleteBefore(ts([{ source: "spotify_extended", from: "2015-01-04T12:00:00Z", to: "2026-12-06T12:00:00Z" }]), "2024-03-06"), false, "a source that starts later does not cover the early years");
  assert.equal(historyCompleteBefore(ts([]), "2024-03-06"), false);
  assert.equal(historyCompleteBefore(ts(all, []), "2024-03-06"), false);
  assert.equal(historyCompleteBefore(ts(all), "2009-06-01"), false, "a night before the first week has no history to speak of");
  const reading = { available: true, history_complete: true, weeks_after: 8, tracks: [{ title: "Fjara", plays_before: 2, plays_window_before: 0, plays_after: 5 }] };
  assert.deepEqual(livedMarks(["Fjara", "Ótta"], reading).rows.map((r) => r.mark), ["before", "none-before"]);
  assert.deepEqual(livedMarks(["Fjara", "Ótta"], { ...reading, truncated: true }).rows.map((r) => r.mark), ["before", null]);
});


test("setlist keeps unknown separate from zero while showing actual recorded counts", () => {
  const reading = { available: true, artists_matched: 1, weeks_after: 8, tracks:[
    { title:"One", plays_before:12, plays_window_before:2, plays_after:8 },
    { title:"Two", plays_before:0, plays_window_before:0, plays_after:4 },
    { title:"Four / Five", plays_before:4, plays_window_before:1, plays_after:1 },
  ] };
  const songs = ["One","Two","Three","Four"];
  const m = livedMarks(songs,reading);
  assert.deepEqual(m.rows.map(r => [r.before,r.windowBefore,r.after]), [[12,2,8],[null,null,4],[null,null,null],[null,null,null]]);
  assert.equal(m.summary.unknownBefore,3);
  assert.equal(m.summary.moreRecorded,2);
  assert.equal(m.summary.comparisonUnknown,4);
  assert.equal(m.summary.moreSince,0);
  assert.match(livedSummary(m.summary),/3 earlier histories unconfirmed/);
  assert.doesNotMatch(livedSummary(m.summary),/0 with no earlier|0 played more/);
  assert.match(livedCounts(m.rows[0]),/12 recorded before concert week.*8 wk before\/after: 2 \/ 8/);
  assert.match(livedCounts(m.rows[1]),/unconfirmed.*— \/ 4/);
  const complete = {...reading,history_complete:true,comparison_complete:true};
  const verified=livedMarks(songs,complete);
  assert.deepEqual(verified.rows.map(r => r.mark),["before","none-before","none-before",null]);
  assert.equal(verified.summary.moreSince,2);
  assert.equal(verified.rows[2].before,0);
  const truncated=livedMarks(songs,{...complete,truncated:true});
  assert.equal(truncated.rows[1].before,null);
  assert.equal(truncated.summary.moreSince,0);
  assert.equal(truncated.summary.moreRecorded,0);
  assert.equal(livedMarks(["Never"],{...complete,artists_matched:0,tracks:[]}).rows[0].before,null);
  assert.equal(livedMarks(["Malformed"],{...complete,tracks:[{title:"Malformed",plays_before:null,plays_after:0}]}).rows[0].mark,null);
  const zero=livedMarks(["Never"],{...complete,tracks:[]});
  assert.match(livedSummary(zero.summary),/1 with no earlier plays recorded.*0 played more since/);
});

test("comparison coverage requires both equal windows of known weeks under one source", () => {
  const date="2022-03-16", w=weekOfNight(date);
  const ts=vault({}, {first:addW(w,-8),count:17});
  assert.equal(historyCompleteAround(ts,date,8),true);
  assert.equal(historyCompleteAround({...ts,meta:{...ts.meta,unconfirmedWeekStarts:[addW(w,1)]}},date,8),false);
  assert.equal(historyCompleteAround({...ts,meta:{...ts.meta,weekStarts:ts.meta.weekStarts.slice(1)}},date,8),false);
  const split=[{from:addW(w,-8)+"T12:00Z",to:w+"T12:00Z"},{from:w+"T12:00Z",to:addW(w,9)+"T12:00Z"}];
  assert.equal(historyCompleteAround({...ts,meta:{...ts.meta,sourceSpans:split}},date,8),false);
});

test("explicit covers use separate original artist reads from the same build", async () => {
  const result={artist:"Performer",matchType:"exact",coverMetadataVersion:1,sets:[
    {songs:["One","One","Two"], coverArtists:[null,"Original","Original"]},
    {songs:["Three"],coverArtists:["Other"]},
  ]};
  assert.deepEqual(livedSongCredits(result).map(c=>c.artist),["Performer","Original","Original","Other"]);
  assert.ok(livedSongCredits({...result,matchType:"tour-reference"}).every(c=>!c.original));
  assert.ok(livedSongCredits({...result,coverMetadataVersion:undefined}).every(c=>!c.original));
  const calls=[];
  const data = (id, count) => ({available:true, artists_matched:1, weeks_after:8,
    meta:{active_build:{id}},tracks:[{title:"One",plays_before:count,plays_window_before:1,plays_after:3}]});
  const read = async keys => { calls.push(keys[0]); return keys[0]==="performer"?data(1,2):keys[0]==="original"?data(1,21):data(2,100); };
  const {reading,rowReadings}=await readLived(result,"2022-03-16",vault({}),read);
  assert.deepEqual(calls,["performer","original","other"]);
  const m=livedMarks(livedSongCredits(result).map(c=>c.song),reading,rowReadings);
  assert.equal(m.rows[0].before,2);
  assert.equal(m.rows[1].before,21);
  assert.equal(m.rows[2].before,0);
  assert.equal(m.rows[3].before,null,"different build never mixed");
  calls.length=0;
  await readLived(result,"2022-03-16",vault({}),async keys=>{calls.push(keys);return null});
  assert.equal(calls.length,1,"no cover reads when signed out");
});
