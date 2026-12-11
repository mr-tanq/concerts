// LDE.7 Listening Mirror Wrapped: honesty rules of the story deck, safe
// rendering, bundled-only artwork, projection binding and session isolation.
// SYNTHETIC documents only (scripts/lde/fixtures/wrapped-synthetic.mjs).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildWrapped, buildAllTime, buildLive, buildLiveAll, liveMonths, liveKey, nightsOut, withEncore, ARTIST_ALIASES, songKey, withTime, mixtapeStory, seasonsStory, artistWeeks, longestRun, loyalStory, ageStory, homeStory, yearCoverage, companionOnlyVault, listeningTime, yearChips, aura, stencil, TOP_N } from "../js/listening-data/wrapped-model.js";
import { storyHTML, isBundledImage, isCoverURL, isPreviewURL, soundOf, artHTML, mountWrapped, stencilSVG, storyDuration, inkSet } from "../js/listening-data/wrapped.js";
import { doc2023, doc2024, doc2025, doc2026, coverageMixed, coverageCompanionOnly, syntheticVault, syntheticAllTime, syntheticConcerts, syntheticSetlists, syntheticPlanned, syntheticWeekly, syntheticSongInfo, syntheticCountry } from "./lde/fixtures/wrapped-synthetic.mjs";

const TODAY = "2026-12-10";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const BASE = "https://owner.example.invalid/concerts/";
const ids = (w) => w.stories.map((s) => s.id);
const story = (w, id) => w.stories.find((s) => s.id === id);
const allText = (w) => JSON.stringify(w);

const build = (year, doc, coverage = coverageMixed()) => buildWrapped({ year, doc, coverage, years: [2023, 2024, 2025, 2026], today: TODAY });

test("a complete year: the full framing, top fives only, overlap and partial duration stated", () => {
  const w = build(2024, doc2024());
  assert.equal(w.available, true);
  assert.equal(w.framing.mode, "full");
  assert.equal(w.framing.title, "2024, played back");
  assert.equal(w.framing.kicker, "The Year in Record");
  // The arc: something recognisable, presence before volume, the records, a countdown to the peak, a calm end, notes last.
  assert.deepEqual(ids(w), ["intro", "rhythm", "plays", "time", "discoveries", "top-albums", "top-tracks", "repeat", "top-artists", "top-artist", "moments", "outro", "method"]);
  for (const id of ["top-artists", "top-tracks", "top-albums"]) assert.equal(story(w, id).items.length, TOP_N, id);
  assert.ok(doc2024().top_artists.length > TOP_N, "the document has more; only five are shown");
  // Duration measured for part of the plays: a lower bound, never a total.
  const t = story(w, "time");
  assert.equal(t.lead, "You spent at least");
  assert.match(t.note, /Measured for 76% of your plays/);
  assert.match(t.note, /none is guessed/);
  // Sources overlap in some months and aren't reconciled: said, twice.
  assert.match(story(w, "plays").note, /aren't reconciled yet/);
  assert.ok(story(w, "method").lines.some((l) => /may be counted twice/.test(l)));
  assert.match(story(w, "discoveries").note, /New on record/);
  assert.equal(story(w, "plays").daysOf, 366, "a share of the year only for a complete year");
  assert.equal(story(w, "outro").headline, "That was 2024.");
});

test("copy describes what happened: no volume claims, no labels, no shame", () => {
  for (const [y, d] of [[2023, doc2023()], [2024, doc2024()], [2025, doc2025()], [2026, doc2026()]]) {
    const t = allText(build(y, d));
    assert.doesNotMatch(t, /loudest|night owl|only \d|just \d|a good start|Wrapped/i, String(y));
  }
  const r = story(build(2024, doc2024()), "rhythm");
  assert.equal(r.headline, "Most often, around 10 pm.");
  assert.equal(r.line, "Fridays most of all.");
});

test("the countdown keeps the number one for its own story; the constant appears only when it differs", () => {
  const w = build(2024, doc2024());
  const five = story(w, "top-artists");
  const html = storyHTML(five, { esc, base: BASE });
  assert.doesNotMatch(html, new RegExp(five.items[0].name), "number one is not revealed in the countdown");
  assert.match(html, />Next\.</);
  for (const x of five.items.slice(1)) assert.match(html, new RegExp(x.name.replace(/[.*+?^${}()|[\]\\&]/g, (c) => (c === "&" ? "&amp;" : `\\${c}`))));
  assert.ok(!ids(w).includes("constant"), "the number one is also the most present");
  assert.match(story(w, "top-artist").line, /on 303 of your 351 days with music/);
  const doc = doc2024();
  doc.top_artists[2].active_days = 330;
  const w2 = build(2024, doc);
  const c = story(w2, "constant");
  assert.equal(c.artist.name, doc.top_artists[2].name);
  assert.equal(c.line, "On 330 of your 351 days with music.");
  assert.ok(ids(w2).indexOf("constant") === ids(w2).indexOf("top-artist") + 1, "loyalty right after the peak");
});

test("the repeat shows raw counts; endings stay honest for every framing", () => {
  const w = build(2024, doc2024());
  assert.match(story(w, "repeat").line, /^[\d,]+ plays on [\d,]+ days?\.$/);
  assert.equal(story(build(2025, doc2025()), "outro").line, "The months that aren't on record stay unknown, not silent.");
  const now = story(build(2026, doc2026(), coverageCompanionOnly()), "outro");
  assert.equal(now.headline, "A first chapter.");
  assert.match(now.line, /since 3 December/);
  assert.equal(story(w, "method").id, ids(w).at(-1), "the liner notes come last");
});

test("the stencil portrait is deterministic, made of numbers, and never an image", () => {
  assert.deepEqual(stencil("Velvet Arcade"), stencil("Velvet Arcade"));
  assert.notDeepEqual(stencil("Velvet Arcade"), stencil("Nadia Sol"));
  const svg = stencilSVG(esc, '<b onclick="x">Ev&il</b>', { hero: true });
  assert.doesNotMatch(svg, /<b |onclick=|<img|https?:/);
  assert.match(svg, /<text class="wr-st-tag"[^>]*>BB<\/text>/, "initials from the name, escaped");
  for (const m of svg.matchAll(/ (?:d|x|y|cx|cy|r|width|height|transform|stroke-width)="([^"]*)"/g)) assert.match(m[1], /^[-\d. a-zA-Z()]*$/);
  assert.equal(storyDuration(0), 5000);
  assert.equal(storyDuration(1000), 12000);
});

test("a year with a gap in coverage is framed as recorded, not as the whole year", () => {
  const w = build(2025, doc2025());
  assert.equal(w.framing.mode, "partial");
  assert.equal(w.framing.title, "2025, as recorded");
  assert.equal(w.framing.subtitle, "Your vault holds January–December, except February. Missing months are unknown, not silent.");
  assert.deepEqual(yearCoverage(2025, coverageMixed(), TODAY).innerGaps, [1]);
  assert.ok(story(w, "method").lines.some((l) => /unknown, not as silence/.test(l)));
  assert.equal(yearCoverage(2025, coverageMixed(), TODAY).months[1], "gap");
  // Fully measured: a plain total.
  assert.equal(story(w, "time").lead, "You spent");
  assert.doesNotMatch(allText(w), /Your 2025 in music/);
});

test("unknown listening time is absent, never shown as zero", () => {
  const doc = doc2023();
  assert.equal(listeningTime(doc).known, false);
  const w = build(2023, doc);
  assert.ok(!ids(w).includes("time"), "no time story");
  assert.match(story(w, "plays").note, /wasn't measured/);
  assert.ok(story(w, "method").lines.includes("No listening time was measured for these plays."));
  assert.doesNotMatch(allText(w), /\b0 (hours|minutes)\b/);
  // Measured rows but zero milliseconds, or no measured rows: still unknown.
  assert.equal(listeningTime({ listening_ms_measured: 0, duration_coverage: { listens_measured: 3, share_measured: 1 } }).known, false);
  assert.equal(listeningTime({ listening_ms_measured: 5000, duration_coverage: { listens_measured: 0, share_measured: 0 } }).known, false);
});

test("the first year on record has no discoveries story: everything would be new", () => {
  const w = build(2023, doc2023());
  assert.ok(ids(w).includes("first-year"));
  assert.ok(!ids(w).includes("discoveries"));
  assert.equal(w.framing.mode, "partial", "Last.fm starts in March");
  assert.equal(w.framing.subtitle, "Your vault holds March–December. Missing months are unknown, not silent.");
});

test("Companion-only data is never presented as the owner's complete history", () => {
  for (const coverage of [coverageMixed(), coverageCompanionOnly()]) {
    const w = build(2026, doc2026(), coverage);
    assert.equal(w.framing.mode, "companion");
    assert.equal(w.framing.title, "2026, as your phone heard it");
    assert.match(w.framing.subtitle, /This is not your complete listening history/);
    assert.match(w.framing.subtitle, /since 3 December/);
    assert.doesNotMatch(allText(w), /Your 2026 in music|this year in music/);
    assert.ok(!ids(w).includes("discoveries") && !ids(w).includes("first-year"), "no 'new to you' claims from a week of data");
    assert.equal(story(w, "top-artist").scope, "on record");
    assert.ok(story(w, "method").lines[0].startsWith("Only the Companion recorded plays here"));
    const html = storyHTML(story(w, "top-artist"), { esc, base: BASE });
    assert.match(html, /of your plays on record/);
    assert.doesNotMatch(html, /all your plays/);
  }
  assert.equal(companionOnlyVault(coverageCompanionOnly()), true);
  assert.equal(companionOnlyVault(coverageMixed()), false);
});

test("the current year is 'so far', through today", () => {
  const cov = yearCoverage(2026, coverageMixed(), TODAY);
  assert.equal(cov.inProgress, true);
  assert.equal(cov.months[11], "recorded");
  const chips = yearChips([2024, 2026, 2025], TODAY);
  assert.deepEqual(chips.map((c) => [c.year, c.inProgress]), [[2026, true], [2025, false], [2024, false]]);
});

test("a missing document is not a Wrapped", () => {
  assert.deepEqual(build(2022, null), { year: 2022, available: false, stories: [] });
});

test("every story renders as escaped HTML with no external URL", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const doc = doc2024();
  doc.top_artists[0].name = evil;
  doc.top_tracks[0].name = evil;
  doc.top_albums[0].name = evil;
  doc.top_new_artists[0].name = evil;
  const w = build(2024, doc);
  for (const s of w.stories) {
    const html = storyHTML(s, { esc, base: BASE, artworkFor: () => ({ artist: "https://cdn.example.com/a.jpg", album: "//evil.example/x.png" }) });
    assert.doesNotMatch(html, /<img src=x/, s.id);
    assert.doesNotMatch(html, /onerror="/, s.id);
    assert.doesNotMatch(html, /https?:\/\/|\/\/evil/, s.id);
    // Inline styles carry numbers only.
    for (const m of html.matchAll(/style="([^"]*)"/g)) assert.match(m[1], /^[-\w:;.%() ]*$/, `${s.id}: ${m[1]}`);
  }
});

test("artwork: only bundled raster images of this site, otherwise a generated aura", () => {
  assert.equal(isBundledImage("assets/artists/velvet.jpg", BASE), true);
  assert.equal(isBundledImage(`${BASE}assets/covers/a-b_c.webp`, BASE), true);
  for (const bad of ["https://cdn.example.com/assets/a.jpg", "//evil.example/assets/a.jpg", "assets/a.svg", "assets/a.jpg?x=1", "assets/a.jpg#t",
    "data:image/png;base64,AAAA", "javascript:alert(1)", "../assets/a.jpg", "assets/../../a.jpg", "img/a.jpg", "", null, "assets/" + "a".repeat(3000) + ".jpg"])
    assert.equal(isBundledImage(bad, BASE), false, String(bad).slice(0, 60));
  assert.match(artHTML(esc, { name: "Velvet Arcade", url: "assets/artists/velvet.jpg", base: BASE }), /<img src="https:\/\/owner\.example\.invalid\/concerts\/assets\/artists\/velvet\.jpg"/);
  const aurHtml = artHTML(esc, { name: "Velvet Arcade", url: "https://cdn.example.com/v.jpg", base: BASE });
  assert.doesNotMatch(aurHtml, /<img/);
  assert.match(aurHtml, />VA</);
  assert.deepEqual(aura("Velvet Arcade"), aura("Velvet Arcade"), "deterministic");
});

test("covers: albums and songs ask for a catalogue cover; only the catalogues' https image hosts are accepted", () => {
  for (const ok of ["https://is1-ssl.mzstatic.com/image/thumb/Music/x/600x600bb.jpg", "https://is5-ssl.mzstatic.com/a.jpg",
    "https://coverartarchive.org/release-group/0c9b9f47-0a2b-4d6e-9c1a-2f4c1b3d5e6f/front-500"]) assert.equal(isCoverURL(ok), true, ok);
  for (const bad of ["http://is1-ssl.mzstatic.com/a.jpg", "https://evil.example/a.jpg", "https://is1-ssl.mzstatic.com.evil.example/a.jpg",
    "https://user@coverartarchive.org/x", "https://coverartarchive.org:8443/x", "javascript:alert(1)", "data:image/png;base64,AA", "", null, undefined])
    assert.equal(isCoverURL(bad), false, String(bad));
  const evil = '"><img src=x onerror=alert(1)>';
  const w = build(2024, doc2024());
  const htmlOf = (id) => storyHTML(w.stories.find((s) => s.id === id), { esc, base: BASE });
  assert.equal((htmlOf("top-albums").match(/data-cover-album=/g) || []).length, 5, "every album asks for its cover");
  assert.equal((htmlOf("top-tracks").match(/data-cover-track=/g) || []).length, 5, "every song in the setlist too");
  assert.match(htmlOf("repeat"), /data-cover-track="Glass Harbour"/);
  const tag = artHTML(esc, { name: evil, url: null, base: BASE, cover: { artist: evil, album: evil } });
  assert.doesNotMatch(tag, /"><img|<img src=x/, "the names stay text inside the attributes");
  // A bundled image wins, and asks for nothing.
  assert.doesNotMatch(artHTML(esc, { name: "A", url: "assets/artists/a.jpg", base: BASE, cover: { artist: "A", album: "B" } }), /data-cover/);
});

// ---------------------------------------------------------------------
// All years: one deck over the whole record.
// ---------------------------------------------------------------------
function allTime({ companionOnly = false } = {}) {
  const a = syntheticAllTime({ companionOnly });
  const v = syntheticVault({ companionOnly });
  const ones = {};
  for (const y of v.years) ones[y] = a.top("artist", String(y), 1).items[0] || null;
  const top = { artist: a.top("artist", "all", 5).items, track: a.top("track", "all", 5).items, album: a.top("album", "all", 5).items };
  return buildAllTime({ rows: a.stats.rows, top, ones, coverage: v.coverage, today: TODAY, overlapMonths: a.top("artist", "all", 5).possible_double_count_months });
}

test("all years: totals add up, the arc is fixed, and nothing is guessed", () => {
  const w = allTime();
  assert.equal(w.year, "all");
  assert.equal(w.available, true);
  assert.deepEqual(w.stories.map((s) => s.id),
    ["all-intro", "all-count", "all-skyline", "all-ones", "all-artists", "all-tracks", "all-albums", "all-longest", "all-outro", "all-notes"]);
  const rows = syntheticAllTime().stats.rows;
  const plays = rows.reduce((n, r) => n + r.plays, 0);
  const count = w.stories.find((s) => s.id === "all-count");
  assert.equal(count.headline, `${plays.toLocaleString("en-US")} plays on record.`);
  assert.match(JSON.stringify(count), /At least|Measured listening/, "partial time is a floor, never a total");
  assert.match(JSON.stringify(count), /more than one source/, "overlap months are flagged");
  assert.equal(w.stories.find((s) => s.id === "all-skyline").headline, "2024 was the fullest.");
  assert.equal(w.stories.find((s) => s.id === "all-ones").headline, "Velvet Arcade topped 3 years.");
  for (const k of ["all-artists", "all-tracks", "all-albums"]) assert.ok(w.stories.find((s) => s.id === k).items.length <= TOP_N, k);
  assert.doesNotMatch(JSON.stringify(w), /Wrapped|loudest|night owl|only \d/i);
  assert.equal(w.stories.find((s) => s.id === "all-outro").headline, "The record isn't finished.", "the current year is still open");
});

test("all years from Companion only: never called the whole history; no year-over-year stories", () => {
  const w = allTime({ companionOnly: true });
  assert.equal(w.framing.mode, "companion");
  assert.match(w.framing.subtitle, /not your complete listening history/);
  assert.doesNotMatch(JSON.stringify(w), /every year|all your listening|whole history/i);
  assert.doesNotMatch(JSON.stringify(w), /more than one source/, "no overlap claimed where there is none");
  const ids = w.stories.map((s) => s.id);
  for (const k of ["all-skyline", "all-ones"]) assert.ok(!ids.includes(k), `${k} needs more than one year`);
  assert.equal(buildAllTime({ rows: [], top: {}, ones: {}, coverage: coverageMixed(), today: TODAY }).available, false);
});

test("all-years stories render escaped, with numeric-only inline styles", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const a = syntheticAllTime();
  const top = { artist: a.top("artist", "all", 5).items, track: a.top("track", "all", 5).items, album: a.top("album", "all", 5).items };
  top.artist[0] = { ...top.artist[0], name: evil };
  top.track[0] = { ...top.track[0], name: evil, artist: evil };
  const w = buildAllTime({ rows: a.stats.rows, top, ones: { 2023: { name: evil, plays: 3 }, 2024: { name: "B", plays: 2 } }, coverage: coverageMixed(), today: TODAY });
  for (const s of w.stories) {
    const html = storyHTML(s, { esc, base: BASE, artworkFor: () => ({ artist: "https://cdn.example.com/a.jpg" }) });
    assert.doesNotMatch(html, /<img src=x|onerror="|https?:\/\//, s.id);
    for (const m of html.matchAll(/style="([^"]*)"/g)) assert.match(m[1], /^[-\w:;.%() ]*$/, `${s.id}: ${m[1]}`);
  }
  for (const y of [2023, 2024, 2025, 2026, 1999]) assert.ok(inkSet(y) >= 0 && inkSet(y) < 6);
  assert.equal(inkSet("all"), 0);
});

// ---------------------------------------------------------------------
// Encore: the concert archive next to the record.
// ---------------------------------------------------------------------
function live2024({ recordedAll = true, concerts = syntheticConcerts().concerts } = {}) {
  const a = syntheticAllTime();
  const v = syntheticVault();
  const toMap = (items) => new Map(items.map((x) => [liveKey(x.name), { name: x.name, plays: x.plays }]));
  const months = liveMonths(concerts, 2024, TODAY);
  const monthPlays = Object.fromEntries(months.map((m) => [m, new Map([...toMap(a.top("artist", m, 500).items)].map(([k, x]) => [k, x.plays]))]));
  const recorded = recordedAll ? (ym) => yearCoverage(Number(ym.slice(0, 4)), v.coverage, TODAY).months[Number(ym.slice(5, 7)) - 1] === "recorded" : () => false;
  return buildLive({ year: 2024, concerts, origins: syntheticConcerts().origins, played: toMap(a.top("artist", "2024", 500).items), monthPlays, recorded, overlap: [], today: TODAY });
}

test("encore: nights out from the archive, seen live next to plays, the month after a show, origins", () => {
  const st = live2024();
  assert.deepEqual(st.map((s) => s.id), ["live", "live-route", "live-heard", "live-effect", "live-origins"]);
  const [nights, , heard, effect, origins] = st;
  assert.equal(nights.headline, "6 nights out.");
  assert.deepEqual(nights.facts, ["9 artists on stage", "1 festival", "4 cities in 3 countries", "Most nights at The Foundry (3)"], "NL and Netherlands are one country");
  assert.equal(nights.dates.find((d) => d.festival).name, "Summer Static", "a festival goes by its name");
  assert.equal(heard.items[0].name, "Velvet Arcade");
  assert.equal(heard.items[0].seen, "14 March");
  assert.equal(effect.name, "Velvet Arcade");
  assert.deepEqual([effect.before, effect.after], [{ label: "February", plays: 41 }, { label: "April", plays: 163 }]);
  assert.equal(origins.headline, "Artists from 6 countries.");
  assert.match(origins.note, /^2 artists have no known origin/, "unknown origins are counted as unknown");
});

test("encore: no comparison without both months on record; future shows are not nights out; seenArtists is honoured", () => {
  assert.ok(!live2024({ recordedAll: false }).some((s) => s.id === "live-effect"));
  const concerts = [...syntheticConcerts().concerts, { date: "2024-12-30", artist: "Future Act", lineup: ["Future Act"], venue: "X", city: "Y", country: "NL" }];
  const n = nightsOut(concerts, "2024-12-29").filter((x) => x.date.startsWith("2024"));
  assert.equal(n.length, 6, "a show after today is a plan, not a night out");
  const curated = syntheticConcerts().concerts.map((c) => (c.date === "2024-06-21" ? { ...c, seenArtists: ["Sable Coast"] } : c));
  assert.equal(live2024({ concerts: curated })[0].facts[0], "7 artists on stage", "only who was actually watched");
  assert.deepEqual(buildLive({ year: 2022, concerts: syntheticConcerts().concerts, today: TODAY }), [], "no shows, no encore");
});

test("encore over all years: first night, most seen, top ten live, and it sits before the ending", () => {
  const { concerts, origins } = syntheticConcerts();
  const st = buildLiveAll({ concerts, origins, top: syntheticAllTime().top("artist", "all", 500).items, today: TODAY });
  assert.deepEqual(st.map((s) => s.id), ["all-live", "all-room", "all-live-heard", "all-origins"]);
  assert.equal(st[0].headline, "13 nights out since 2009.");
  assert.equal(st[0].first.name, "Brass Lighthouse");
  assert.deepEqual(st[0].rows.map((r) => r.label), ["Seen most", "Your room", "Busiest year"]);
  assert.equal(st[2].headline, "You've seen 9 of your top 10 live.");
  assert.equal(st[2].items.find((x) => x.name === "Juno Reyes").seen, 0);
  const deck = withEncore(allTime(), st);
  assert.deepEqual(deck.stories.slice(-6).map((s) => s.id), ["all-live", "all-room", "all-live-heard", "all-origins", "all-outro", "all-notes"]);
  assert.match(deck.stories.at(-1).lines.at(-1), /concert archive.*matched to your record by name only/, "the liner notes say where it comes from");
  assert.doesNotMatch(JSON.stringify(st), /loudest|superfan|biggest fan|only \d/i);
});

test("encore: an explicit alias joins one artist's two names, and nothing looser does", async () => {
  // Last.fm knows Chilly Gonzales as "Gonzales"; the archive uses the full stage name.
  assert.equal(liveKey("Gonzales"), liveKey("Chilly Gonzales"));
  assert.notEqual(liveKey("Muse"), liveKey("Museum"));
  assert.notEqual(liveKey("Mono"), liveKey("Monolord"));
  const concerts = [{ date: "2024-10-12", artist: "Chilly Gonzales", lineup: ["Chilly Gonzales"], venue: "Hall Seven", city: "Northbridge", country: "NL" }];
  const all = buildLiveAll({ concerts, top: [{ name: "Gonzales", plays: 1318 }, { name: "Muse", plays: 900 }], today: TODAY });
  const heard = all.find((s) => s.id === "all-live-heard");
  assert.equal(heard.items.find((x) => x.name === "Gonzales").seen, 1, "seen live, not 'not yet live'");
  assert.equal(heard.items.find((x) => x.name === "Muse").seen, 0);
  // The same list as the rest of the app (js/identity.js artistKeys()).
  const identity = readFileSync(new URL("../js/identity.js", import.meta.url), "utf8");
  for (const [a, b] of Object.entries(ARTIST_ALIASES))
    assert.match(identity, new RegExp(`key === "${a}" \\|\\| key === "${b}"|key === "${b}" \\|\\| key === "${a}"`), `${a} = ${b} in identity.js`);
  // In a year's deck the two names' plays add up.
  const h = harness({ live: { concerts, origins: {} } });
  await tick(); await tick();
  h.extraTop = [{ name: "Gonzales", plays: 40 }, { name: "Chilly Gonzales", plays: 2 }];
  const deck = await h.view.deck(2024);
  const st = deck.stories.find((s) => s.id === "live-heard");
  assert.equal(st.items.find((x) => /gonzales/i.test(x.name)).plays, 42);
});

function liveFull(year = 2024, extra = {}) {
  const a = syntheticAllTime(), v = syntheticVault(), { concerts, origins } = syntheticConcerts();
  const toMap = (items) => new Map(items.map((x) => [liveKey(x.name), { name: x.name, plays: x.plays }]));
  const recorded = (ym) => yearCoverage(Number(ym.slice(0, 4)), v.coverage, TODAY).months[Number(ym.slice(5, 7)) - 1] === "recorded";
  return buildLive({ year, concerts, origins, played: toMap(a.top("artist", String(year), 500).items), recorded, today: TODAY,
    setlists: syntheticSetlists(), tracks: a.top("track", String(year), 500).items, allTracks: a.top("track", "all", 500).items, planned: syntheticPlanned(), ...extra });
}

test("songs on the night: exact setlists only, the song you played most, and a song first heard live", () => {
  assert.equal(songKey("Glass Harbour (Live at Paradiso)"), songKey("glass harbour"));
  assert.equal(songKey("Glass Harbour - 2019 Remaster"), songKey("Glass Harbour"));
  const st = liveFull();
  assert.deepEqual(st.map((s) => s.id), ["live", "live-route", "live-heard", "live-waited", "live-first", "live-origins"]);
  const waited = st.find((s) => s.id === "live-waited");
  assert.equal(waited.song, "Glass Harbour");
  assert.match(waited.line, /one of 8 songs that night\. You played it 212 times this year\.$/);
  const first = st.find((s) => s.id === "live-first");
  assert.equal(first.song, "Tidewater Hymn");
  assert.match(first.line, /came 3 days later; 64 plays since\.$/);
  assert.ok(!JSON.stringify(st).includes("Lantern Light"), "a setlist from another night of the tour is not used");
  // "First" needs the vault listening in the months before the show.
  assert.ok(!liveFull(2024, { recorded: () => false }).some((s) => s.id === "live-first"));
  assert.ok(!liveFull(2024, { setlists: null }).some((s) => s.id === "live-waited" || s.id === "live-first"));
});

test("the route, your room, and next on the bill (future shows only, the current year only)", () => {
  const route = liveFull().find((s) => s.id === "live-route");
  assert.deepEqual(route.stops.map((x) => x.city), ["Harbourtown", "Northbridge", "Saltmere", "Eastvale", "Harbourtown"]);
  assert.equal(route.headline, "4 cities, in order.");
  assert.match(liveFull()[0].facts.at(-1), /^Most nights at The Foundry \(3\)$/);
  const now = liveFull(2026);
  assert.deepEqual(now.map((s) => s.id), ["next-bill"], "the current year shows what's next, even before its first night");
  const next = now[0];
  assert.equal(next.headline, "4 nights ahead.");
  assert.equal(next.line, "Planned for the next twelve months, 2 with a ticket in hand.");
  assert.ok(next.items.every((x) => x.date > TODAY));
  assert.ok(!liveFull(2024).some((s) => s.id === "next-bill"), "a past year doesn't");
  const { concerts, origins } = syntheticConcerts();
  const all = buildLiveAll({ concerts, origins, top: [], today: TODAY, planned: syntheticPlanned() });
  assert.deepEqual(all.map((s) => s.id), ["all-live", "all-room", "all-origins", "all-next"]);
  assert.equal(all[1].name, "The Foundry");
  assert.equal(all[1].headline, "6 nights in one room.");
});

test("encore stories render escaped, with numeric-only inline styles", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const concerts = syntheticConcerts().concerts.map((c) => ({ ...c, venue: evil, venueFamily: evil, city: evil, lineup: c.lineup.map((n) => (n === "Velvet Arcade" ? "Velvet Arcade" : n)) }));
  concerts.push({ date: "2024-03-20", artist: evil, lineup: [evil], venue: evil, city: evil, country: evil });
  const planned = [{ date: "2027-01-01", artist: evil, city: evil, practical: { ticketBought: true } }];
  const setlists = { "x-evil": { artists: { e: { artist: evil, sets: [{ songs: [evil, "b"] }], matchType: "exact" } } } };
  concerts.push({ id: "x-evil", date: "2024-03-21", artist: evil, lineup: [evil], venue: evil, city: "Elsewhere", country: "NL" });
  const st = [...live2024({ concerts }), ...buildLiveAll({ concerts, origins: { [liveKey(evil)]: { country: "GB", countryName: evil } }, top: [{ name: evil, plays: 9 }], today: TODAY, planned }),
    ...buildLive({ year: 2024, concerts, today: TODAY, setlists, tracks: [{ name: evil, artist: evil, plays: 9 }], planned }),
    ...buildLive({ year: 2026, concerts, today: TODAY, planned })];
  for (const id of ["live-route", "live-waited", "all-room", "all-next", "next-bill"]) assert.ok(st.some((x) => x.id === id), id);
  assert.ok(st.length >= 6);
  for (const s of st) {
    const html = storyHTML(s, { esc, base: BASE });
    assert.ok(html.length > 50, s.id);
    assert.doesNotMatch(html, /<img src=x|onerror="/, s.id);
    for (const m of html.matchAll(/style="([^"]*)"/g)) assert.match(m[1], /^[-\w:;.%() ]*$/, `${s.id}: ${m[1]}`);
  }
});

// ---------------------------------------------------------------------
// mountWrapped: projection binding and session isolation (fake client).
// ---------------------------------------------------------------------
const P1 = { build_id: 41, projection_run_id: 77, projection_hash: "a".repeat(64) };
const P2 = { build_id: 42, projection_run_id: 78, projection_hash: "b".repeat(64) };
const tick = () => new Promise((r) => setTimeout(r, 0));

function harness({ signedIn = true, companionOnly = false, live = null, catalog = false, weekly = true, lookupWait = 2_500, slow = false } = {}) {
  const vault = syntheticVault({ companionOnly });
  let meta = { ...vault.meta, ...P1 };
  const calls = [];
  const listeners = new Set();
  const auth = { signedIn, isSignedIn() { return this.signedIn; }, onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  let failNext = null;
  let gate = null;
  const client = {
    async wrapped(year = null, { fresh = false, projection = null } = {}) {
      calls.push(["wrapped", year, projection, fresh]);
      if (gate) await gate;
      if (projection && projection.projection_hash !== meta.projection_hash) throw Object.assign(new Error("x"), { code: "projection_mismatch" });
      if (failNext) { const c = failNext; failNext = null; throw Object.assign(new Error("x"), { code: c }); }
      return year == null ? { years: vault.years, meta } : { year, available: !!vault.docs[year], wrapped: vault.docs[year] || null, meta };
    },
    async coverage({ fresh = false, projection = null } = {}) {
      calls.push(["coverage", null, projection, fresh]);
      return { ...vault.coverage, meta };
    },
    async stats(grain, { projection = null } = {}) {
      calls.push(["stats", grain, projection, false]);
      if (projection && projection.projection_hash !== meta.projection_hash) throw Object.assign(new Error("x"), { code: "projection_mismatch" });
      return { ...syntheticAllTime().stats, meta };
    },
    async top(kind, period, limit, { projection = null } = {}) {
      calls.push(["top", `${kind}:${period}`, projection, false]);
      const r = syntheticAllTime().top(kind, period, limit);
      if (h.extraTop && kind === "artist" && /^\d{4}$/.test(period)) r.items = [...r.items, ...h.extraTop];
      return { ...r, meta };
    },
    async weeklySeries(cursor, limit, { projection = null } = {}) {
      calls.push(["weeklySeries", `${cursor}:${limit}`, projection, false]);
      if (projection && projection.projection_hash !== meta.projection_hash) throw Object.assign(new Error("x"), { code: "projection_mismatch" });
      return weekly ? { ...syntheticWeekly(), meta } : { available: false, reason: "weekly_not_projected", meta };
    },
  };
  const root = { innerHTML: "", addEventListener() {} };
  const asked = { song: [], country: [] };
  const lookups = catalog ? {
    songFor: async (q) => { asked.song.push(q); return slow ? new Promise(() => {}) : syntheticSongInfo(q); },
    countryFor: async (q) => { asked.country.push(q); return slow ? new Promise(() => {}) : syntheticCountry(q); },
    home: "GR",
  } : {};
  const view = mountWrapped(root, { esc, client, auth, live: () => live, base: BASE, now: () => Date.parse(`${TODAY}T12:00:00Z`), doc: null, win: null, lookupWait, ...lookups });
  const h = {
    view, root, calls, auth, asked,
    setProjection(p) { meta = { ...meta, ...p }; },
    failNext(code) { failNext = code; },
    hold() { let release; gate = new Promise((r) => { release = r; }); return () => { gate = null; release(); }; },
    changeSession(signedIn) { auth.signedIn = signedIn; for (const fn of listeners) fn(); },
    extraTop: null,
  };
  return h;
}

test("the year list, the coverage and every year's deck come from one projection", async () => {
  const h = harness();
  await tick(); await tick();
  assert.equal(h.view.state.phase, "ready");
  assert.deepEqual(h.view.state.years, [2023, 2024, 2025, 2026]);
  assert.deepEqual(h.calls[0], ["wrapped", null, null, false]);
  assert.deepEqual(h.calls[1], ["coverage", null, P1, false], "coverage is bound to the list's projection");
  assert.match(h.root.innerHTML, /data-year="2026"[\s\S]*So far/);
  const deck = await h.view.deck(2024);
  assert.deepEqual(h.calls.find(([k, y]) => k === "wrapped" && y === 2024), ["wrapped", 2024, P1, false]);
  for (const [, , p] of h.calls.slice(2)) assert.deepEqual(p, P1, "every read of the deck is bound to the same projection");
  assert.equal(deck.framing.title, "2024, played back");
});

test("the All years card opens one deck read from the same projection", async () => {
  const h = harness();
  await tick(); await tick();
  assert.match(h.root.innerHTML, /data-year="all"[\s\S]*data-year="2026"/, "All years comes first");
  const deck = await h.view.deck("all");
  assert.equal(deck.year, "all");
  const reads = h.calls.slice(2);
  assert.ok(reads.length >= 4);
  for (const [, , p] of reads) assert.deepEqual(p, P1, "every all-years read is bound to the index projection");
  assert.ok(reads.some(([k, what]) => k === "top" && what === "artist:2024"), "each year's number one");
});

test("the encore reads plays from the same projection, and nothing extra without an archive", async () => {
  const h = harness({ live: syntheticConcerts() });
  await tick(); await tick();
  const deck = await h.view.deck(2024);
  assert.deepEqual(deck.stories.slice(-7).map((s) => s.id), ["live", "live-route", "live-heard", "live-effect", "live-origins", "outro", "method"]);
  const reads = h.calls.slice(2);
  assert.ok(reads.some(([k, what]) => k === "top" && what === "artist:2024"));
  assert.ok(reads.some(([k, what]) => k === "top" && what === "artist:2024-04"), "the month after the March show");
  for (const [, , p] of reads) assert.deepEqual(p, P1);
  assert.ok(!reads.some(([k, what]) => k === "top" && /^track:(\d{4}|all)$/.test(what)), "no setlists: no song reads beyond each month's first");
  const all = await h.view.deck("all");
  assert.ok(all.stories.some((s) => s.id === "all-live"));
  const plain = harness();
  await tick(); await tick();
  const d = await plain.view.deck(2024);
  assert.ok(!d.stories.some((s) => s.id.startsWith("live")));
  assert.ok(!plain.calls.slice(2).some(([k, what]) => k === "top" && /^artist:\d{4}$/.test(what)), "no concert archive and no home: no year artist list");
});

test("a vault with one year offers no All years card", async () => {
  const h = harness({ companionOnly: true });
  await tick(); await tick();
  assert.deepEqual(h.view.state.years, [2026]);
  assert.doesNotMatch(h.root.innerHTML, /data-year="all"/);
  assert.match(h.root.innerHTML, /data-year="2026"/);
});

test("if the statistics change meanwhile, it re-reads everything from the new projection once", async () => {
  const h = harness();
  await tick(); await tick();
  h.setProjection(P2);
  const deck = await h.view.deck(2025);
  assert.equal(deck.year, 2025);
  const tail = h.calls.slice(2).map(([k, y, p, f]) => [k, y, p?.projection_hash?.[0] ?? null, f]);
  assert.deepEqual(tail.slice(0, 4), [["wrapped", 2025, "a", false], ["wrapped", null, null, true], ["coverage", null, "b", true], ["wrapped", 2025, "b", false]]);
  assert.ok(tail.slice(4).length > 0 && tail.slice(4).every(([, , p]) => p === "b"), "the rest of the deck is read from the new projection only");
});

test("a session change mid-read drops the result and starts again; nothing is kept", async () => {
  const h = harness();
  await tick(); await tick();
  const release = h.hold();
  const pending = h.view.deck(2024);
  h.changeSession(true);
  release();
  await assert.rejects(pending, { code: "superseded" });
  await tick(); await tick();
  assert.equal(h.view.state.phase, "ready", "reloaded for the new session");
  // Signing out empties the view.
  h.changeSession(false);
  await tick();
  assert.equal(h.view.state.phase, "signed_out");
  assert.deepEqual(h.view.state.years, []);
  assert.doesNotMatch(h.root.innerHTML, /data-year/);
});

test("signed out: no request is made", async () => {
  const h = harness({ signedIn: false });
  await tick();
  assert.equal(h.calls.length, 0);
  assert.equal(h.view.state.phase, "signed_out");
});

test("server errors are shown by code; a not-ready projection offers no retry loop", async () => {
  const h = harness();
  await tick(); await tick();
  h.failNext("projection_not_ready");
  await h.view.refresh();
  assert.equal(h.view.state.phase, "error");
  assert.doesNotMatch(h.root.innerHTML, /data-wr="retry"/);
  assert.doesNotMatch(h.root.innerHTML, /projection_not_ready/, "a sentence, not a code");
  h.failNext("network");
  await h.view.refresh();
  assert.match(h.root.innerHTML, /data-wr="retry"/);
});

// ---------------------------------------------------------------------
// Time and place: mixtape, seasons, most loyal, musical age, home and away.
// ---------------------------------------------------------------------
const mon = (track, recorded = true) => ({ recorded, track, items: [] });
const tr = (name, artist, plays) => ({ name, artist, plays });

test("the mixtape: each recorded month's song, blank where the month isn't on record", () => {
  const months = Array.from({ length: 12 }, (_, i) => (i === 1 ? mon(null, false) : mon(tr(`Song ${i}`, "Velvet Arcade", 10 + i))));
  months[3] = mon(tr("Glass Harbour", "Velvet Arcade", 90));
  const s = mixtapeStory(2024, months);
  assert.equal(s.id, "mixtape");
  assert.equal(s.sideA.length, 6); assert.equal(s.sideB.length, 6);
  assert.equal(s.sideA[1].name, null); assert.equal(s.sideA[1].recorded, false);
  assert.deepEqual(s.peak, { month: "April", name: "Glass Harbour", artist: "Velvet Arcade", plays: 90 });
  assert.deepEqual(s.sound, { artist: "Velvet Arcade", track: "Glass Harbour" });
  assert.equal(s.headline, "11 months, 11 songs.");
  assert.match(s.note, /^1 month isn't on record/);
  // The same song topping two months is one song.
  months[4] = mon(tr("Glass Harbour (Live)", "Velvet Arcade", 40));
  assert.equal(mixtapeStory(2024, months).headline, "11 months, 10 songs: some months agreed.");
  assert.equal(mixtapeStory(2024, months.map((m, i) => (i < 9 ? mon(null, false) : m))), null, "fewer than four months: no tape");
});

test("seasons: the leader of each season with two months on record; a full list makes the count a floor", () => {
  const a = (name, plays) => ({ name, plays });
  const m = (items, recorded = true) => ({ recorded, track: null, items });
  const months = Array.from({ length: 12 }, () => m([a("Nadia Sol", 20), a("Kite Theory", 5)]));
  months[11] = m([a("Velvet Arcade", 200), a("Nadia Sol", 10)]);                // December belongs to this year's winter
  months[5] = m([a("Sable Coast", 50), a("Nadia Sol", 1)]); months[6] = m([a("Sable Coast", 50), a("Nadia Sol", 2)]);
  months[8] = m([], false); months[9] = m([], false);                         // autumn: one month on record
  const s = seasonsStory(2024, months, 2);
  assert.deepEqual(s.items.map((x) => [x.season, x.name]), [["Winter", "Velvet Arcade"], ["Spring", "Nadia Sol"], ["Summer", "Sable Coast"]]);
  assert.equal(s.items[0].atLeast, true, "missing from January's full list");
  assert.equal(s.items[1].atLeast, false);
  assert.equal(s.items[1].plays, 60);
  assert.equal(s.headline, "3 seasons, 3 voices.");
  assert.match(s.note, /^Winter is January, February and December of this year\./);
  assert.equal(seasonsStory(2024, months.map((x, i) => (i < 3 ? x : m([], false))), 2), null, "one season only: nothing to compare");
});

test("most loyal: the longest run of consecutive weeks, within the year or across all years", () => {
  const w = syntheticWeekly();
  const { artists } = artistWeeks(w, 2024);
  assert.equal(artists[0].name, "Velvet Arcade");
  assert.equal(longestRun([1, 2, 3, 5, 6, 7, 8, 10]).length, 4);
  assert.deepEqual(longestRun([]), { length: 0, from: null, to: null });
  const y = loyalStory("loyal", 2024, w, TODAY);
  assert.equal(y.name, "Velvet Arcade");
  assert.equal(y.weeks, 27);
  assert.equal(y.headline, "Not one week missed.");
  assert.match(y.line, /^From the week of 4 February to the week of 4 August: at least one play every week\.$/);
  assert.equal(y.strip.filter((k) => k === "run").length, 27);
  assert.ok(y.strip.length >= 52 && y.strip.length <= 53);
  const all = loyalStory("all-loyal", "all", w, TODAY);
  assert.equal(all.name, "Kite Theory", "a run across the new year counts in all years");
  assert.equal(all.weeks, 44);
  assert.match(all.line, /2024 to the week of .* 2025:/);
  assert.equal(all.strip, null);
  assert.equal(loyalStory("loyal", 2024, { available: false }, TODAY), null);
  assert.equal(loyalStory("loyal", 2023, w, TODAY).weeks, 5);
  assert.equal(loyalStory("loyal", 2024, { ...w, artists: [w.artists[1]] }, TODAY), null, "every other week: no run of four");
});

test("musical age: a plays-weighted median of the release years found, never a guess", () => {
  const songs = [["A", 2024, 100], ["B", 2019, 40], ["C", 2016, 30], ["D", 1997, 20], ["E", 1989, 10], ["F", null, 500], ["G", 2030, 50]]
    .map(([name, released, plays]) => ({ name, artist: "X", released, plays }));
  const s = ageStory(2024, songs, 7);
  assert.equal(s.released, 2019);
  assert.equal(s.headline, "2024 sounded like 2019.");
  assert.match(s.line, /^Half of these plays went to music released in 2019 or earlier, 5 years before\. 50% to songs from 2024\.$/);
  assert.deepEqual(s.oldest, { name: "E", artist: "X", released: 1989 });
  assert.match(s.note, /^Release years found for 5 of your 7 most played songs/);
  assert.equal(s.decades.reduce((n, d) => n + d.share, 0), 100);
  assert.equal(ageStory(2024, songs.slice(1), 6), null, "fewer than five dated songs");
});

test("home and away: shares among plays whose artist's country is known, only when most are", () => {
  const list = [["Nadia Sol", 300, "GR"], ["Velvet Arcade", 200, "GB"], ["Kite Theory", 100, "NL"], ["Orrin Vale", 100, "IE"], ["Moth", 100, "GR"], ["Unknown", 100, null]]
    .map(([name, plays, country]) => ({ name, plays, country }));
  const s = homeStory("home-world", 2024, list, "GR");
  assert.equal(s.home.share, 50);
  assert.equal(s.headline, "Greece 50%, the world 50%.");
  assert.deepEqual(s.items.map((x) => x.code), ["GB", "IE", "NL"]);
  assert.match(s.note, /^Country known for 5 of 6 artists \(89% of their plays\)/);
  assert.equal(homeStory("home-world", 2024, list.map((x, i) => (i < 3 ? { ...x, country: null } : x)), "GR"), null, "under 60% known");
  assert.equal(homeStory("home-world", 2024, list, "Greece"), null, "home is an ISO code");
});

test("withTime places the stories after the fullest month, before the encore and the end", () => {
  const deck = buildWrapped({ year: 2024, doc: doc2024(), coverage: coverageMixed(), years: [2024], today: TODAY });
  const out = withTime(deck, [{ id: "mixtape" }, null, { id: "age" }]);
  const ids = out.stories.map((s) => s.id);
  assert.equal(ids.indexOf("mixtape"), ids.indexOf("moments") + 1);
  assert.equal(ids.indexOf("age"), ids.indexOf("mixtape") + 1);
  assert.ok(ids.indexOf("age") < ids.indexOf("outro"));
  assert.equal(withTime(deck, []), deck);
});

test("the deck reads time and place from the same projection; the catalogue gets song and artist names only", async () => {
  const h = harness({ catalog: true });
  await tick(); await tick();
  const deck = await h.view.deck(2024);
  const ids = deck.stories.map((s) => s.id);
  for (const id of ["mixtape", "seasons", "loyal", "age", "home-world"]) assert.ok(ids.includes(id), id);
  assert.equal(ids.indexOf("mixtape"), ids.indexOf("moments") + 1);
  for (const [, , p] of h.calls.slice(2)) assert.deepEqual(p, P1);
  assert.ok(h.calls.some(([k, what]) => k === "weeklySeries" && what === "0:100"));
  assert.ok(h.calls.some(([k, what]) => k === "top" && what === "track:2024-07"), "each recorded month's song");
  assert.ok(!h.calls.some(([k, what]) => k === "top" && /^(track|artist):2023-0[12]$/.test(what)), "never a month of another year");
  const mix = deck.stories.find((s) => s.id === "mixtape");
  assert.equal(mix.sideA[3].name, "Glass Harbour");
  assert.equal(deck.stories.find((s) => s.id === "loyal").name, "Velvet Arcade");
  assert.equal(deck.stories.find((s) => s.id === "age").released > 1980, true);
  assert.equal(deck.stories.find((s) => s.id === "home-world").home.code, "GR");
  for (const q of h.asked.song) assert.deepEqual(Object.keys(q).sort(), ["artist", "track"]);
  for (const q of h.asked.country) assert.deepEqual(Object.keys(q), ["artist"]);
  const all = await h.view.deck("all");
  assert.ok(all.stories.some((s) => s.id === "all-loyal" && s.name === "Kite Theory"));
  assert.ok(all.stories.some((s) => s.id === "all-home-world"));
  // 2025 has February off record: its slot is blank, and nothing is read for it.
  const d25 = await h.view.deck(2025);
  assert.equal(d25.stories.find((s) => s.id === "mixtape").sideA[1].recorded, false);
  assert.ok(!h.calls.some(([k, what]) => k === "top" && what === "track:2025-02"));
});

test("catalogue answers that don't arrive in time leave their stories out; nothing else waits", async () => {
  const h = harness({ catalog: true, slow: true, lookupWait: 20 });
  await tick(); await tick();
  const deck = await h.view.deck(2024);
  const ids = deck.stories.map((s) => s.id);
  assert.ok(!ids.includes("age") && !ids.includes("home-world"));
  assert.ok(ids.includes("mixtape") && ids.includes("loyal"));
  const plain = harness({ weekly: false });
  await tick(); await tick();
  const d = await plain.view.deck(2024);
  assert.ok(!d.stories.some((s) => ["loyal", "age", "home-world"].includes(s.id)), "no weekly series, no catalogue: no such stories");
});

test("previews: only Apple's preview host over https; a story sounds like the song it is about", () => {
  assert.equal(isPreviewURL("https://audio-ssl.itunes.apple.com/itunes-assets/x/y.m4a"), true);
  for (const u of ["http://audio-ssl.itunes.apple.com/x.m4a", "https://audio-ssl.itunes.apple.com.evil.example/x", "https://evil.example/x.m4a",
    "https://u:p@audio-ssl.itunes.apple.com/x", "https://audio-ssl.itunes.apple.com:8443/x", "javascript:alert(1)", null, ""]) assert.equal(isPreviewURL(u), false, String(u));
  const deck = buildWrapped({ year: 2024, doc: doc2024(), coverage: coverageMixed(), years: [2024], today: TODAY });
  const by = (id) => deck.stories.find((s) => s.id === id);
  assert.deepEqual(soundOf(by("top-tracks")), { artist: "Velvet Arcade", track: "Glass Harbour" });
  assert.equal(soundOf(by("intro")), null);
  assert.deepEqual(soundOf({ id: "mixtape", sound: { artist: "A", track: "B" } }), { artist: "A", track: "B" });
  assert.deepEqual(soundOf({ id: "live-waited", song: "S", artist: "A" }), { artist: "A", track: "S" });
});

test("time and place stories render escaped, with numeric-only inline styles", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const months = Array.from({ length: 12 }, (_, i) => ({ recorded: i !== 2, track: { name: evil, artist: evil, plays: 5 + i }, items: [{ name: evil, plays: 9 }, { name: `${evil}2`, plays: 3 }] }));
  const w = syntheticWeekly();
  w.artists[0].name = evil;
  const st = [mixtapeStory(2024, months), seasonsStory(2024, months, 50), loyalStory("loyal", 2024, w, TODAY), loyalStory("all-loyal", "all", w, TODAY),
    ageStory(2024, Array.from({ length: 6 }, (_, i) => ({ name: evil, artist: evil, plays: 3 + i, released: 1990 + i })), 6),
    homeStory("home-world", 2024, Array.from({ length: 6 }, (_, i) => ({ name: evil, plays: 10, country: ["GR", "GB", "US"][i % 3] })), "GR")];
  for (const s of st) {
    assert.ok(s, "every story is built");
    const html = storyHTML(s, { esc, base: BASE });
    assert.ok(html.length > 50, s.id);
    assert.doesNotMatch(html, /<img src=x|onerror="/, s.id);
    for (const m of html.matchAll(/style="([^"]*)"/g)) assert.match(m[1], /^[-\w:;.%() ]*$/, `${s.id}: ${m[1]}`);
  }
});

test("wall pieces: bundled stencil illustrations behind the text, never in the way of reading", () => {
  const deck = buildWrapped({ year: 2024, doc: doc2024(), coverage: coverageMixed(), years: [2024], today: TODAY });
  const intro = storyHTML(deck.stories[0], { esc, base: BASE });
  assert.match(intro, /^<div class="wr-mural" aria-hidden="true"><\/div>/);
  assert.doesNotMatch(storyHTML(deck.stories.find((s) => s.id === "rhythm"), { esc, base: BASE }), /wr-mural/);
  const css = readFileSync(new URL("../css/wrapped.css", import.meta.url), "utf8");
  const urls = [...css.matchAll(/url\("\.\.\/assets\/wrapped\/stencils\/([a-z-]+\.webp)"\)/g)].map((m) => m[1]);
  assert.ok(urls.length >= 13);
  for (const f of new Set(urls)) assert.ok(readFileSync(new URL(`../assets/wrapped/stencils/${f}`, import.meta.url)).length < 200_000, `${f} is small`);
});

test("listening time: shown only when most plays were measured, never as a tiny growing floor", () => {
  const low = { ...doc2024(), listening_ms_measured: 6 * 3_600_000, duration_coverage: { listens_measured: 120, listens_unmeasured: 11_354, share_measured: 0.0105 } };
  const deck = buildWrapped({ year: 2024, doc: low, coverage: coverageMixed(), years: [2024], today: TODAY });
  assert.ok(!deck.stories.some((s) => s.id === "time"));
  assert.ok(deck.stories.find((s) => s.id === "method").lines.includes("Listening time is measured for only 1% of plays, too few for a total, so it isn't shown."));
  const half = { ...low, duration_coverage: { ...low.duration_coverage, share_measured: 0.5 } };
  assert.ok(buildWrapped({ year: 2024, doc: half, coverage: coverageMixed(), years: [2024], today: TODAY }).stories.some((s) => s.id === "time"));
});
