// LDE.6 listening-data layer: flag, providers, compatibility adapters,
// section-by-section fallback, dual-run parity and the vault hero.
// SYNTHETIC data only: every artist, track and count below is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { readLdeMode, writeLdeMode, applyLdeModeFromHash, LDE_FLAG_KEY } from "../js/listening-data/flags.js";
import { snapshotDataset } from "../js/listening-data/snapshot-provider.js";
import { createLdeProvider } from "../js/listening-data/lde-provider.js";
import { ldeToIdentity, countsIndex, tracksByArtist, monthKeyIn } from "../js/listening-data/lde-adapters.js";
import { selfView, createListeningDataController } from "../js/listening-data/index.js";
import { compareListening } from "../js/listening-data/parity.js";
import { SECTIONS } from "../js/listening-data/provider.js";
import { initIdentity, renderHero, renderExplore } from "../js/identity.js";

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
}

// ---------------------------------------------------------------- fixtures
const ARTISTS = ["Synthetic Alpha", "Synthetic Béta", "Synthetic Gamma", "Synthetic Delta", "Synthetic Epsilon",
  "Synthetic Zeta", "Synthetic Eta", "Synthetic Theta", "Synthetic Iota", "Synthetic Kappa", "Synthetic Lambda", "Synthetic Mu"];
const PLAYS = [900, 800, 700, 600, 500, 400, 300, 200, 150, 100, 50, 25];

function snapshotFixture() {
  const weekStarts = ["2023-12-31", "2024-01-07", "2024-06-02", "2025-03-02"];
  const artists = {};
  ARTISTS.forEach((name, i) => {
    const total = PLAYS[i];
    artists[name.toLowerCase()] = { name, weeks: { "2023-12-31": Math.floor(total * 0.1), "2024-01-07": Math.floor(total * 0.4), "2024-06-02": Math.floor(total * 0.2),
      "2025-03-02": total - Math.floor(total * 0.1) - Math.floor(total * 0.4) - Math.floor(total * 0.2) } };
  });
  const identity = {
    meta: { lastUpdated: "2026-11-30T12:00:00.000Z", lastfmUser: "synthetic", artistCountsComplete: true },
    profile: { totalScrobbles: PLAYS.reduce((a, b) => a + b, 0), registeredAt: "2015-01-01T00:00:00.000Z", url: "https://example.invalid/u" },
    topArtistsOverall: ARTISTS.map((name, i) => ({ name, playcount: PLAYS[i], url: null })),
    topArtistsMonth: ARTISTS.slice(0, 8).map((name, i) => ({ name, playcount: 20 - i, url: null })),
    artistCounts: { overall: Object.fromEntries(ARTISTS.map((n, i) => [n.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, ""), PLAYS[i]])), month: {} },
    topTracksByArtist: {},
    topTracks: ARTISTS.slice(0, 10).map((a, i) => ({ name: `Song ${i}`, artist: a, playcount: 100 - i, url: null })),
    topAlbums: [], recentTracks: [{ name: "Song 0", artist: ARTISTS[0], playedAt: "2026-11-30T11:00:00.000Z" }],
  };
  return { identity, timeseries: { meta: { lastUpdated: "2026-11-30T12:00:00.000Z", weekStarts }, artists } };
}

const META = (o = {}) => ({
  build_id: 7, projection_run_id: 3, versions: { matcher: "m0", qualifier: "q1", projection: "p1" }, timezone: "Europe/Amsterdam",
  computed_at: "2026-12-08T10:00:00.000Z", projection_hash: "h1", needs_rebuild: false, cross_source_reconciled: false, caveats: ["synthetic caveat"], ...o,
});

/** A fake owner client answering the four allowlisted reads from a synthetic vault. */
function vaultClient({ sources = ["lastfm_export"], scale = 1, needsRebuild = false, share = null, status, failOn = null, hash = "h1" } = {}) {
  const meta = META({ needs_rebuild: needsRebuild, projection_hash: hash });
  const total = Math.round(PLAYS.reduce((a, b) => a + b, 0) * scale);
  const items = (kind) => ARTISTS.map((name, i) => ({ rank: i + 1, key: name.toLowerCase(), name: kind === "artist" ? name : `Song ${i}`,
    artist: kind === "artist" ? undefined : name, plays: Math.round(PLAYS[i] * scale) }));
  const calls = [];
  return {
    calls,
    invalidated: 0,
    invalidate() { this.invalidated++; },
    async call(fn, args = {}) {
      calls.push([fn, args]);
      if (failOn === fn) { const e = new Error("x"); e.code = "projection_not_ready"; throw e; }
      if (fn === "lde_projection_status") return status ?? { active_build_id: 7, ready: true,
        runs: [{ run_id: 3, build_id: 7, timezone: "Europe/Amsterdam", status: "complete", projection_hash: hash, completed_at: meta.computed_at }] };
      if (fn === "lde_stats" && args.p_grain === "all") return { rows: [{ period: "all", plays: total, qualified: 0, source_asserted: total, indeterminate: 3, not_qualified: 0,
        listening_ms_measured: share === null ? 0 : 3_600_000 * 100, listens_measured: share === null ? 0 : 10, listens_unmeasured: 5, share_measured: share }], meta };
      if (fn === "lde_stats" && args.p_grain === "year") return { rows: [{ period: "2024", plays: Math.round(total * 0.6 * 1) }, { period: "2025", plays: total - Math.round(total * 0.6) }], meta };
      if (fn === "lde_top") {
        const order = args.p_order || "plays";
        const ranked = order === "ms" ? [
          { rank: 1, name: "Synthetic Long", artist: args.p_kind === "artist" ? undefined : "Synthetic Band", plays: 1, listening_ms_measured: 18_000_000 },
          { rank: 2, name: "Synthetic Short", artist: args.p_kind === "artist" ? undefined : "Synthetic Band", plays: 7, listening_ms_measured: 90_000 },
          { rank: 3, name: "Synthetic Unknown", artist: args.p_kind === "artist" ? undefined : "Synthetic Band", plays: 20, listening_ms_measured: 0 },
        ] : items(args.p_kind);
        return { kind: args.p_kind, period: args.p_period, order, entities: ARTISTS.length, items: ranked.slice(0, args.p_limit), meta };
      }
      if (fn === "lde_coverage_report") return {
        sources: Object.fromEntries(sources.map((s) => [s, { first_day: "2015-03-01", last_day: "2026-12-01", gap_months: [], plays: total, share_measured: share }])),
        months_with_multiple_sources: sources.length > 1 ? ["2020-01", "2020-02"] : [], meta };
      throw new Error(`unexpected ${fn}`);
    },
    // The typed read methods of js/lde/owner-client.js.
    status() { return this.call("lde_projection_status", {}); },
    stats(grain) { return this.call("lde_stats", { p_grain: grain }); },
    top(kind, period, limit, o = {}) { return this.call("lde_top", { p_kind: kind, p_period: period, p_limit: limit, ...(o.order ? { p_order: o.order } : {}) }); },
    coverage() { return this.call("lde_coverage_report", {}); },
  };
}
const signedIn = () => true;

// ---------------------------------------------------------------- flag
test("the LDE flag defaults to the vault and persists explicit rollback", () => {
  const st = memoryStorage();
  assert.equal(readLdeMode(st), "lde");
  assert.equal(writeLdeMode("shadow", st), "shadow");
  st.setItem(LDE_FLAG_KEY, "on-please");
  assert.equal(readLdeMode(st), "off", "an unknown value is off");
  assert.equal(writeLdeMode("off", st), "off");
  assert.deepEqual(st.keys(), [LDE_FLAG_KEY], "off is a persistent rollback");
  assert.equal(readLdeMode(st), "off");
  assert.equal(writeLdeMode("lde", st), "lde");
  assert.equal(readLdeMode(st), "lde");
  assert.throws(() => writeLdeMode("yes", st));
});

test("a #lde= fragment sets the flag once and keeps the other fragment parameters", () => {
  const st = memoryStorage();
  const urls = [];
  const loc = { hash: "#gh=o/r/t&lde=lde", pathname: "/concerts/", search: "?x=1" };
  assert.equal(applyLdeModeFromHash(loc, { replaceState: (_s, _t, u) => urls.push(u) }, st), "lde");
  assert.deepEqual(urls, ["/concerts/?x=1#gh=o%2Fr%2Ft"]);
  assert.equal(applyLdeModeFromHash({ hash: "", pathname: "/", search: "" }, null, st), "lde", "no fragment: unchanged");
  applyLdeModeFromHash({ hash: "#lde=bogus", pathname: "/", search: "" }, { replaceState() {} }, st);
  assert.equal(readLdeMode(st), "lde", "an unknown value is ignored");
});

// ---------------------------------------------------------------- adapters
test("the snapshot provider passes the public files through unchanged", () => {
  const { identity, timeseries } = snapshotFixture();
  const ds = snapshotDataset(identity, timeseries);
  assert.equal(ds.identity, identity);
  assert.equal(ds.timeseries, timeseries);
  assert.equal(ds.state, "ok");
  for (const c of ["hero", "rankings", "artistCounts", "artistTracks", "weeklyArtistSeries", "recentTracks"]) assert.ok(ds.capabilities.has(c), c);
  assert.equal(snapshotDataset({ meta: {} }, null).state, "empty");
});

test("the vault adapter builds the identity view the existing components read", async () => {
  const ds = await createLdeProvider({ client: vaultClient({ share: 0.4 }), isSignedIn: signedIn }).load({ now: new Date("2026-12-08T12:00:00Z") });
  assert.equal(ds.state, "ok");
  const v = ds.identity;
  assert.equal(v.meta.source, "lde");
  assert.ok(v.meta.lastUpdated);
  assert.equal(v.profile.totalScrobbles, PLAYS.reduce((a, b) => a + b, 0));
  assert.equal(v.profile.url, null);
  assert.equal(v.profile.registeredAt, "2015-03-01T00:00:00.000Z", "since = the first day in the vault");
  assert.equal(v.topArtistsOverall.length, 12);
  assert.equal(v.topArtistsMonth.length, 8);
  assert.deepEqual(v.topArtistsOverall[0], { name: "Synthetic Alpha", playcount: 900, url: null });
  assert.equal(v.artistCounts.overall["synthetic beta"], 800, "keys normalised like identity.js (diacritics removed)");
  assert.equal(v.meta.artistCountsComplete, true);
  assert.deepEqual(v.topTracks[0], { name: "Song 0", artist: "Synthetic Alpha", playcount: 900, url: null });
  assert.deepEqual(v.topTracksByArtist["synthetic alpha"], [{ name: "Song 0", playcount: 900 }]);
  assert.deepEqual(v.recentTracks, [], "no recent plays from the vault");
  assert.equal(ds.timeseries, null, "no weekly per-artist series in LDE.5");
  assert.ok(!ds.capabilities.has("weeklyArtistSeries") && !ds.capabilities.has("recentTracks"));
  assert.deepEqual(v.listening, { measuredMs: 360_000_000, shareMeasured: 0.4, unmeasuredPlays: 5, estimate: null });
});

test("measured rankings use independent bounded server reads and preserve play indexes", async () => {
  const client = vaultClient({ share: 0.4 });
  const ds = await createLdeProvider({ client, isSignedIn: signedIn }).load({ now: new Date("2026-12-08T12:00:00Z") });
  assert.equal(ds.identity.topArtistsOverall[0].name, "Synthetic Alpha");
  assert.equal(ds.identity.artistCounts.overall["synthetic long"], undefined);
  const m = ds.identity.measuredRankings;
  assert.deepEqual(Object.keys(m), ["artistsOverall", "artistsMonth", "tracks", "albums"]);
  assert.deepEqual(m.artistsOverall.map((a) => [a.name, a.measuredMs]), [["Synthetic Long", 18_000_000], ["Synthetic Short", 90_000]]);
  assert.equal(m.tracks[0].artist, "Synthetic Band");
  assert.equal(m.albums[0].image, null);
  assert.deepEqual(client.calls.filter(([,a]) => a.p_order === "ms").map(([,a]) => [a.p_kind, a.p_period, a.p_limit]),
    [["artist","all",12], ["artist","2026-12",8], ["track","all",12], ["album","all",8]]);
  const noTime = vaultClient();
  assert.equal((await createLdeProvider({ client: noTime, isSignedIn: signedIn }).load()).identity.measuredRankings, null);
  assert.ok(!noTime.calls.some(([,a]) => a.p_order === "ms"));
});

test("measured ranking errors do not replace play rankings; a changed run is never mixed", async () => {
  for (const failure of ["network", "invalid"]) {
    const client = vaultClient({ share: 0.4 });
    const read = client.top.bind(client);
    client.top = async (k,p,l,o) => {
      const result = await read(k,p,l,o);
      if (o?.order !== "ms") return result;
      if (failure === "network") throw new Error("offline");
      return { ...result, order: "plays" };
    };
    const ds = await createLdeProvider({ client, isSignedIn: signedIn }).load();
    assert.equal(ds.state, "ok");
    assert.equal(ds.identity.measuredRankings, null);
    assert.ok(ds.quality.notes.some((n) => /Measured-time rankings are temporarily unavailable/.test(n)));
    assert.equal(ds.identity.topArtistsOverall[0].name, "Synthetic Alpha");
  }
  const client = vaultClient({ share: 0.4 });
  const read = client.top.bind(client);
  client.top = async (k,p,l,o) => {
    const result = await read(k,p,l,o);
    return o?.order === "ms" ? { ...result, meta: { ...result.meta, projection_hash: "other" } } : result;
  };
  const ds = await createLdeProvider({ client, isSignedIn: signedIn }).load();
  assert.equal(ds.state, "projecting");
  assert.equal(ds.identity, null);
  assert.equal(client.invalidated, 2);
});

test("Self switches existing artist, song and album rankings and falls back without time", async () => {
  const data = (await createLdeProvider({ client: vaultClient({ share: 0.4 }), isSignedIn: signedIn }).load()).identity;
  function element(html = "") {
    const children = [], events = {}, queries = new Map();
    return { html, children, events, dataset: {}, classList: { add() {} }, setAttribute() {},
      appendChild(n) { children.push(n); }, set innerHTML(v) { children.length = 0; this.html = v; },
      addEventListener(name, fn) { events[name] = fn; },
      querySelector(selector) {
        if (!html.includes(selector === "[data-period]" ? "data-period" : selector.replace(/^\./, ""))) return null;
        if (!queries.has(selector)) queries.set(selector, element());
        return queries.get(selector);
      },
      querySelectorAll(selector) {
        if (selector !== "[data-t]") return [];
        return ["artists", "songs", "albums"].map((t) => {
          const key = "tab:" + t;
          if (!queries.has(key)) { const e = element(); e.dataset.t = t; queries.set(key, e); }
          return queries.get(key);
        });
      }
    };
  }
  const dump = (n) => n.html + n.children.map(dump).join("");
  initIdentity({ el: element, esc: String });
  const root = element();
  renderExplore(root, data);
  assert.match(dump(root), /Synthetic Alpha/);
  assert.match(dump(root), /900×/);
  root.children.find((n) => n.html.includes('aria-label="Rank by measured listening time"')).events.click();
  assert.match(dump(root), /Synthetic Long/);
  assert.match(dump(root), /5h 0m/);
  assert.doesNotMatch(dump(root), /Synthetic Alpha|Synthetic Unknown/);
  const bar = () => root.children.find((n) => n.html.includes("explore-modes"));
  bar().querySelectorAll("[data-t]")[1].events.click();
  assert.match(dump(root), /Synthetic Band/);
  assert.match(dump(root), /5h 0m/);
  bar().querySelectorAll("[data-t]")[2].events.click();
  assert.match(dump(root), /5h 0m/);
  bar().querySelectorAll("[data-t]")[0].events.click();
  bar().querySelector("[data-period]").events.click();
  assert.match(dump(root), /This month/);
  assert.match(dump(root), /Synthetic Long/);
  bar().querySelector("[data-period]").events.click();
  renderExplore(root, snapshotFixture().identity);
  assert.doesNotMatch(dump(root), /Rank by measured listening time|Synthetic Long/);
  assert.match(dump(root), /Synthetic Alpha/);
});

test("counts: incomplete rankings are marked incomplete; collisions are summed; tracks are grouped per artist", () => {
  assert.deepEqual(countsIndex([{ name: "Café X", plays: 2 }, { name: "cafe  x", plays: 3 }]), { "cafe x": 5 });
  const v = ldeToIdentity({ statsAll: { rows: [{ plays: 10 }] }, topArtists: { entities: 900, items: [{ name: "A", plays: 10 }] },
    topArtistsMonth: { entities: 1, items: [] }, topTracks: { items: [] }, topAlbums: { items: [] }, coverage: {}, meta: META(), monthKey: "2026-12" });
  assert.equal(v.meta.artistCountsComplete, false, "500 of 900 artists: an absent artist's count is unknown, not zero");
  const t = tracksByArtist(Array.from({ length: 12 }, (_, i) => ({ name: `T${i}`, artist: "Solo", plays: 12 - i })));
  assert.equal(t.solo.length, 8);
  assert.equal(monthKeyIn(new Date("2026-12-31T23:30:00Z"), "Europe/Amsterdam"), "2027-01", "the calendar month of the projection's time zone");
});

test("missing durations never become measured time; estimate is separate", async () => {
  const ds = await createLdeProvider({ client: vaultClient({ share: null }), isSignedIn: signedIn }).load();
  assert.equal(ds.identity.listening.shareMeasured, null);
  assert.ok(ds.quality.notes.some((n) => /no listening time is shown/i.test(n)));
  initIdentity({ el: (h) => h, esc: String });
  const root = { innerHTML: "", appendChild(h) { this.html = h; } };
  assert.equal(renderHero(root, ds.identity), true);
  assert.match(root.html, /Days measured<\/dt><dd[^>]*>—</, "no measured time: a dash, not an estimate");
  assert.doesNotMatch(root.html, /≈|4 min a song/);
  const partial = await createLdeProvider({ client: vaultClient({ share: 0.25 }), isSignedIn: signedIn }).load();
  renderHero(root, { ...partial.identity, qualityNotes: partial.quality.notes });
  assert.match(root.html, /Days measured<\/dt><dd title="Measured play time; 25% of eligible records \(including partial playback\) have measured duration">4</);
  assert.doesNotMatch(root.html, /measured for 25% of plays|\(preview\)/);
  assert.match(root.html, /Listening Vault<\/p>/);
  renderHero(root, { ...partial.identity, listening: {
    ...partial.identity.listening, estimate: {
      estimatedAdditionalMs: 172_800_000, estimatedPlays: 2, stillUnknown: 3,
      estimatedIncludingMeasuredMs: 532_800_000,
    },
  } });
  assert.match(root.html, /Days measured<\/dt><dd[^>]*>4</);
  assert.match(root.html, /Partial estimate: about 6 days including estimates for 2 plays/);
  assert.match(root.html, /3 plays still have no duration/);
  renderHero(root, { ...partial.identity, qualityNotes: ["Sources are not reconciled yet", "Weekly series could not be read"], listening: { measuredMs: 60_000, shareMeasured: 0.0001 } });
  assert.match(root.html, /Days measured<\/dt><dd[^>]*>&lt;1</);
  assert.doesNotMatch(root.html, /Sources are not reconciled|Weekly series could not be read/);
  renderHero(root, { ...partial.identity, listening: { measuredMs: 0, shareMeasured: 0 } });
  assert.match(root.html, /Days measured<\/dt><dd[^>]*>—</);
});

test("the snapshot hero is unchanged by the vault code", () => {
  const { identity } = snapshotFixture();
  initIdentity({ el: (h) => h, esc: String });
  const root = { innerHTML: "", appendChild(h) { this.html = h; } };
  renderHero(root, identity);
  assert.match(root.html, /Days of music<\/dt><dd title="Estimated at about four minutes a song">≈/);
  assert.doesNotMatch(root.html, /Listening Vault/);
});

// ---------------------------------------------------------------- states and fallback
test("vault states: signed out, empty, not ready, projecting, stale, error", async () => {
  const load = (opts, signed = true) => createLdeProvider({ client: vaultClient(opts), isSignedIn: () => signed }).load();
  const out = await load({}, false);
  assert.equal(out.state, "signed_out");
  assert.equal((await load({ status: { active_build_id: null, ready: false, runs: [] } })).state, "empty");
  assert.equal((await load({ status: { active_build_id: 7, ready: false, runs: [] } })).state, "not_ready");
  assert.equal((await load({ status: { active_build_id: 7, ready: false, runs: [{ build_id: 7, status: "building" }] } })).state, "projecting");
  assert.equal((await load({ needsRebuild: true })).state, "stale");
  assert.equal((await load({ failOn: "lde_top" })).state, "not_ready", "the build changed between status and reads");
  assert.equal((await load({ scale: 0 })).state, "empty", "a build without plays");
  const fail = async () => { const e = new Error("x"); e.code = "network"; throw e; };
  const broken = { status: fail, stats: fail, top: fail, coverage: fail };
  const e = await createLdeProvider({ client: broken, isSignedIn: signedIn }).load();
  assert.deepEqual([e.state, e.error], ["error", "network"]);
});

test("section by section: the vault serves what it can, the snapshot the rest; any problem falls back entirely", async () => {
  const { identity, timeseries } = snapshotFixture();
  const snap = snapshotDataset(identity, timeseries);
  const ok = await createLdeProvider({ client: vaultClient({ sources: ["lastfm_export", "spotify_extended"], share: 0.5 }), isSignedIn: signedIn }).load();
  const v = selfView(snap, ok);
  assert.deepEqual(v.sections, { hero: "lde", rankings: "lde", artistSheet: "lde", moments: "snapshot", timeline: "snapshot", insights: "snapshot" });
  assert.equal(v.identity.meta.source, "lde");
  assert.equal(v.timeseries, timeseries, "Insights and the Timeline keep the snapshot");
  assert.ok(v.notes.some((n) => /not reconciled/.test(n) && /2 months/.test(n)), "unreconciled sources are said");
  assert.ok(v.notes.some((n) => /public snapshot: the vault's weekly series is not available/.test(n)));
  const stale = await createLdeProvider({ client: vaultClient({ needsRebuild: true }), isSignedIn: signedIn }).load();
  assert.equal(selfView(snap, stale).source, "lde");
  assert.ok(selfView(snap, stale).notes.some((n) => /waiting for a rebuild/.test(n)));
  for (const state of ["empty", "not_ready", "projecting", "error", "signed_out"]) {
    const fb = selfView(snap, { source: "lde", state, identity: null, capabilities: new Set(), quality: { notes: [] } });
    assert.equal(fb.identity, identity, state);
    assert.equal(fb.timeseries, timeseries, state);
    assert.ok(Object.values(fb.sections).every((s) => s === "snapshot"), state);
  }
  assert.deepEqual(Object.keys(SECTIONS).sort(), Object.keys(v.sections).sort());
});

test("controller: off never reads the vault; shadow never changes the screen; lde switches and falls back; sign-out forgets", async () => {
  const { identity, timeseries } = snapshotFixture();
  const listeners = new Set();
  const auth = { onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  const run = async (mode, client) => {
    const changes = [];
    const provider = createLdeProvider({ client, isSignedIn: signedIn });
    const ctl = createListeningDataController({ mode, provider, auth, onChange: (v) => changes.push(v) });
    ctl.setSnapshot(identity, timeseries);
    await ctl.refresh();
    return { ctl, changes, client };
  };
  const off = await run("off", vaultClient());
  assert.equal(off.client.calls.length, 0, "flag off: no request at all");
  assert.equal(off.ctl.view, null);
  const shadow = await run("shadow", vaultClient());
  assert.equal(shadow.ctl.view, null, "shadow: the snapshot stays on screen");
  assert.deepEqual(shadow.changes, []);
  assert.equal(shadow.ctl.report.kind, "lde-dual-run-report");
  const lde = await run("lde", vaultClient());
  assert.equal(lde.ctl.view.source, "lde");
  assert.equal(lde.changes.length, 1);
  await lde.ctl.refresh();
  assert.equal(lde.changes.length, 1, "an unchanged projection does not re-render");
  // Sign-out: the view and the report are dropped and Self re-renders the snapshot.
  for (const fn of listeners) fn(null);
  assert.equal(lde.ctl.view, null);
  assert.equal(lde.ctl.report, null);
  assert.equal(lde.changes.at(-1), null);
  const t = async () => { throw Object.assign(new Error("x"), { code: "timeout" }); };
  const failing = await run("lde", { status: t, stats: t, top: t, coverage: t });
  assert.equal(failing.ctl.view.source, "snapshot", "an error falls back to the snapshot");
  assert.equal(failing.ctl.view.identity, identity);
});

test("a late vault response after sign-out is discarded", async () => {
  const { identity, timeseries } = snapshotFixture();
  const listeners = new Set();
  const auth = { onChange: (fn) => { listeners.add(fn); return () => {}; } };
  let release;
  const gate = new Promise((r) => { release = r; });
  const inner = vaultClient();
  const slow = { ...inner, invalidate() {}, async call(fn, a) { await gate; return inner.call(fn, a); } };
  const ctl = createListeningDataController({ mode: "lde", provider: createLdeProvider({ client: slow, isSignedIn: signedIn }), auth });
  ctl.setSnapshot(identity, timeseries);
  const pending = ctl.refresh();
  for (const fn of listeners) fn(null);
  release();
  await pending;
  assert.equal(ctl.view, null);
  assert.equal(ctl.report, null);
});

test("a new projection hash invalidates the cached reads", async () => {
  const client = vaultClient({ hash: "h1" });
  const p = createLdeProvider({ client, isSignedIn: signedIn });
  await p.load();
  assert.equal(client.invalidated, 0);
  const client2 = vaultClient({ hash: "h2" });
  client.call = client2.call.bind(client2);
  await p.load();
  assert.equal(client.invalidated, 1);
});

// ---------------------------------------------------------------- parity
test("parity is never claimed before reconciliation; unlike sources are not comparable", async () => {
  const { identity, timeseries } = snapshotFixture();
  const snap = snapshotDataset(identity, timeseries);
  const same = await createLdeProvider({ client: vaultClient({ sources: ["lastfm_export"] }), isSignedIn: signedIn }).load();
  const r = compareListening(snap, same, { now: new Date("2026-12-08T12:00:00Z") });
  assert.equal(r.overall, "not_established", "unreconciled vault: never parity, whatever the checks say");
  assert.equal(r.private, true);
  assert.match(r.claim, /No parity is claimed/);
  const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(byId.total_plays.verdict, "match", "Last.fm alone vs Last.fm snapshot is like for like");
  assert.equal(byId.artist_counts.detail.match, 12);
  assert.equal(byId.top_artists.verdict, "match");
  assert.ok(["match", "differs"].includes(byId.yearly_totals.verdict));
  const off = await createLdeProvider({ client: vaultClient({ sources: ["lastfm_export"], scale: 1.2 }), isSignedIn: signedIn }).load();
  const r2 = compareListening(snap, off);
  assert.equal(r2.checks.find((c) => c.id === "total_plays").verdict, "differs");
  const multi = await createLdeProvider({ client: vaultClient({ sources: ["lastfm_export", "spotify_extended"] }), isSignedIn: signedIn }).load();
  const r3 = compareListening(snap, multi);
  for (const id of ["total_plays", "artist_counts", "yearly_totals"]) {
    const c = r3.checks.find((x) => x.id === id);
    assert.equal(c.verdict, "not_comparable", id);
    assert.match(c.reason, /not reconciled/);
  }
  const spotifyOnly = await createLdeProvider({ client: vaultClient({ sources: ["spotify_extended"] }), isSignedIn: signedIn }).load();
  assert.match(compareListening(snap, spotifyOnly).checks[0].reason, /no Last.fm import yet/);
  const empty = compareListening(snap, { state: "empty", identity: null, quality: {} });
  assert.equal(empty.overall, "unavailable");
});

test("vault-only mode never displays archived counts or timeline on cold start/failure",async()=>{
  const {identity,timeseries}=snapshotFixture();
  const snapshot=snapshotDataset(identity,timeseries);
  const empty=selfView(snapshot,null,{vaultOnly:true});
  assert.equal(empty.identity,null);assert.equal(empty.timeseries,null);
  assert.ok(Object.values(empty.sections).every(s=>s==="unavailable"));
  const ds=await createLdeProvider({client:vaultClient(),isSignedIn:signedIn}).load();
  const partial=selfView(snapshot,ds,{vaultOnly:true});
  assert.equal(partial.source,"lde");assert.equal(partial.identity.meta.source,"lde");
  assert.equal(partial.timeseries,null);assert.equal(partial.sections.timeline,"unavailable");
  const ctl=createListeningDataController({mode:"lde",provider:{load:async()=>{throw Error("offline")}},vaultOnly:true});
  ctl.setSnapshot(identity,timeseries);await ctl.refresh();
  assert.equal(ctl.view.source,"unavailable");assert.equal(ctl.view.identity,null);
});

test("support recommendations do not invent zero plays for a truncated or unavailable vault", async()=>{
  const {supportChoices}=await import("../js/concert-discovery.js");
  const shows=[{date:"2027-01-02",artist:"Headliner",supportingArtists:["Synthetic Unlisted","Known","Unknown"]}];
  const ranked=supportChoices(shows,"2027-01-01",{known:3},false);
  assert.deepEqual(ranked.map(x=>[x.name,x.plays]),[["Known",3],["Synthetic Unlisted",null]]);
  assert.deepEqual(supportChoices(shows,"2027-01-01",null,false).map(x=>[x.name,x.plays]),[["Synthetic Unlisted",null],["Known",null]]);
});

test("vault-only controller publishes basic statistics before weekly pages finish",async()=>{
  const {identity,timeseries}=snapshotFixture();
  const client=vaultClient();
  let release,started;
  const gate=new Promise(r=>{release=r;}),entered=new Promise(r=>{started=r;});
  client.weeklySeries=async()=>{started();await gate;return {available:false,reason:"weekly_not_projected",meta:META()};};
  const changes=[];
  const ctl=createListeningDataController({mode:"lde",vaultOnly:true,provider:createLdeProvider({client,isSignedIn:signedIn}),onChange:v=>changes.push(v)});
  ctl.setSnapshot(identity,timeseries);
  const pending=ctl.refresh();await entered;
  assert.equal(ctl.view.source,"lde");assert.equal(ctl.view.identity.profile.totalScrobbles,PLAYS.reduce((a,b)=>a+b,0));
  assert.equal(ctl.view.timeseries,null);assert.equal(ctl.view.sections.timeline,"unavailable");
  assert.ok(ctl.view.notes.includes("Loading the listening timeline."));
  assert.equal(ctl.report,null);
  release();await pending;
  assert.equal(ctl.view.source,"lde");assert.equal(ctl.view.timeseries,null);
  assert.ok(!ctl.view.notes.includes("Loading the listening timeline."));
  assert.equal(changes.length,2);
});
test("progressive loading clears provisional views on sign-out and discards late results",async()=>{
  const {identity,timeseries}=snapshotFixture();
  let release,started;const gate=new Promise(r=>{release=r;}),entered=new Promise(r=>{started=r;});
  const client=vaultClient();client.weeklySeries=async()=>{started();await gate;return {available:false,meta:META()};};
  const ctl=createListeningDataController({mode:"lde",vaultOnly:true,provider:createLdeProvider({client,isSignedIn:signedIn})});
  ctl.setSnapshot(identity,timeseries);const pending=ctl.refresh();await entered;
  assert.equal(ctl.view.source,"lde");ctl.clear();assert.equal(ctl.view,null);
  release();await pending;assert.equal(ctl.view,null);assert.equal(ctl.report,null);
});
test("weekly projection mismatch withdraws provisional figures before retry",async()=>{
  const {identity,timeseries}=snapshotFixture();
  const client=vaultClient();client.weeklySeries=async()=>({available:false,meta:META({projection_hash:"different"})});
  const changes=[];
  const ctl=createListeningDataController({mode:"lde",vaultOnly:true,provider:createLdeProvider({client,isSignedIn:signedIn}),onChange:v=>changes.push(v?.source??null)});
  ctl.setSnapshot(identity,timeseries);await ctl.refresh();
  assert.deepEqual(changes,["lde",null,"lde",null,"unavailable"]);
  assert.equal(ctl.view.identity,null);
});
test("hero distinguishes loading from unavailable without showing old statistics",()=>{
  initIdentity({el:h=>h,esc:String});
  const root={innerHTML:"",appendChild(h){this.html=h;}};
  assert.equal(renderHero(root,null,{loading:true}),false);
  assert.match(root.html,/Loading listening stats/);
  assert.equal(renderHero(root,null),false);
  assert.match(root.html,/aren’t ready yet/);
});

test("early vault start: owner mode reads before the public files and the view does not depend on them", async () => {
  const { identity, timeseries } = snapshotFixture();
  const auth = { onChange: () => () => {} };
  const changes = [];
  const client = vaultClient();
  const ctl = createListeningDataController({ mode: "lde", vaultOnly: true, provider: createLdeProvider({ client, isSignedIn: signedIn }), auth, onChange: (v) => changes.push(v) });
  // As app.js does at init: an empty placeholder until the public files land.
  ctl.setSnapshot(null, null);
  await ctl.refresh();
  assert.ok(client.calls.length > 0, "the vault is read before the snapshot exists");
  const early = ctl.view;
  assert.equal(early.source, "lde");
  const reportBefore = ctl.report;
  // The public files arrive: the view is the same object (nothing re-renders),
  // only the private comparison report is computed again against them.
  ctl.setSnapshot(identity, timeseries);
  assert.equal(ctl.view, early);
  assert.notEqual(ctl.report, reportBefore);
  assert.equal(ctl.report.kind, "lde-dual-run-report");
  // Compared with a controller that started after the files: identical view.
  const late = createListeningDataController({ mode: "lde", vaultOnly: true, provider: createLdeProvider({ client: vaultClient(), isSignedIn: signedIn }), auth });
  late.setSnapshot(identity, timeseries);
  await late.refresh();
  assert.deepEqual(JSON.parse(JSON.stringify({ ...early, identity: null })), JSON.parse(JSON.stringify({ ...late.view, identity: null })));
  assert.deepEqual(early.identity.topArtistsOverall, late.view.identity.topArtistsOverall);
  assert.equal(changes.length, 1);
});

test("app.js starts the vault read at init but attaches it to the views at the same point as before", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const init = src.slice(src.indexOf("async function init() {"));
  assert.ok(init.indexOf("beginVaultRead();") > 0 && init.indexOf("beginVaultRead();") < init.indexOf('loadRequiredJSON("data/recommendations.json"'),
    "the read starts before the first public file is requested");
  assert.match(src, /function beginVaultRead\(\) \{\n  if \(ldeMode !== "lde" \|\| listeningData\) return null;/, "owner mode only");
  assert.match(src, /async function startListeningData\(\) \{\n  if \(ldeMode === "off" \|\| listeningData \|\| !archiveViewData\) return;/, "the views attach it only after the public files, as before");
  assert.match(src, /function onVaultListeningChange\(\) \{\n[^\n]*\n  if \(!listeningData\) \{ vaultChangeWaiting = true; return; \}/, "no view changes before it is attached");
  assert.match(src, /if \(vaultChangeWaiting\) \{ vaultChangeWaiting = false; onVaultListeningChange\(\); \}/);
  assert.match(src, /await \(listeningData \|\| await beginVaultRead\(\)\?\.catch\(\(\) => null\)\)\?\.refreshNow\(\);/, "a Magic Link sign-in refreshes the early reader");
});

test("the first weekly page overlaps measured rankings without delaying basic statistics", async () => {
  const client = vaultClient({ share: 0.4 });
  const top = client.top.bind(client);
  let releaseRanks, releaseWeekly, weeklyReads = 0;
  const ranksGate = new Promise(resolve => { releaseRanks = resolve; });
  const weeklyGate = new Promise(resolve => { releaseWeekly = resolve; });
  client.top = async (kind, period, limit, o) => {
    if (o?.order === "ms") await ranksGate;
    return top(kind, period, limit, o);
  };
  client.weeklySeries = async () => {
    weeklyReads++;
    await weeklyGate;
    return { available: false, reason: "weekly_not_projected", meta: META() };
  };
  const progress = [];
  const pending = createLdeProvider({ client, isSignedIn: signedIn }).load({
    onProgress: ds => progress.push(ds),
  });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  try {
    await turn();
    assert.equal(weeklyReads, 1, "first weekly page is already in flight");
    assert.equal(progress.length, 0, "rankings still pending");
    releaseRanks();
    await turn();
    assert.equal(progress.length, 1, "basic statistics do not wait for weekly page");
    assert.equal(progress[0].quality.weekly.state, "loading");
    assert.equal(progress[0].identity.measuredRankings.artistsOverall[0].name, "Synthetic Long");
  } finally {
    releaseRanks();
    releaseWeekly();
    await pending;
  }
  assert.equal(weeklyReads, 1, "prefetched page is consumed, not fetched again");
  const result = await pending;
  assert.equal(result.quality.weekly.state, "not_projected");
  assert.deepEqual(result.identity, progress[0].identity);
});

test("a measured projection mismatch drains the prefetched page before retry", async () => {
  const client = vaultClient({ share: 0.4 });
  const top = client.top.bind(client);
  client.top = async (kind, period, limit, o) => {
    const value = await top(kind, period, limit, o);
    return o?.order === "ms"
      ? { ...value, meta: { ...value.meta, projection_hash: "different" } }
      : value;
  };
  let release, weeklyReads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  client.weeklySeries = async cursor => {
    assert.equal(cursor, 0, "failed measured reads must not start more pages");
    weeklyReads++;
    await gate;
    return { available: true, next_cursor: 1, meta: META() };
  };
  const progress = [];
  const pending = createLdeProvider({ client, isSignedIn: signedIn }).load({ onProgress: ds => progress.push(ds) });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(weeklyReads, 1);
    assert.equal(client.calls.filter(([fn]) => fn === "lde_projection_status").length, 1);
    assert.equal(client.invalidated, 0, "no retry while the old request is still in flight");
  } finally {
    release();
    await pending;
  }
  assert.equal(weeklyReads, 2, "one first page for each attempt");
  assert.equal((await pending).state, "projecting");
  assert.equal((await pending).identity, null);
  assert.ok(progress.every(ds => ds === null));
});

test("an early weekly prefetch failure leaves measured and play rankings available", async () => {
  const client = vaultClient({ share: 0.4 });
  const top = client.top.bind(client);
  let release, weeklyReads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  client.top = async (kind, period, limit, o) => {
    if (o?.order === "ms") await gate;
    return top(kind, period, limit, o);
  };
  client.weeklySeries = async () => {
    weeklyReads++;
    throw new Error("offline");
  };
  const pending = createLdeProvider({ client, isSignedIn: signedIn }).load();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(weeklyReads, 1, "weekly request rejected while rankings were pending");
  } finally {
    release();
    await pending;
  }
  const ds = await pending;
  assert.equal(weeklyReads, 1);
  assert.equal(ds.state, "ok");
  assert.equal(ds.quality.weekly.state, "error");
  assert.equal(ds.timeseries, null);
  assert.ok(ds.identity.measuredRankings);
  assert.equal(ds.identity.topArtistsOverall[0].name, "Synthetic Alpha");
});

 test("classified artists keep their play counts but are not in the artist chart", () => {
  const ordinary={name:"Synthetic Band",plays:9};
  const own={name:"Synthetic Creator",plays:25};
  const data=ldeToIdentity({statsAll:{rows:[{plays:34}]},topArtists:{items:[ordinary],entities:1,my_creations:[own],creation_entities:1},topArtistsMonth:{items:[],entities:0,my_creations:[own],creation_entities:1}});
  assert.equal(data.profile.totalScrobbles,34);
  assert.deepEqual(data.topArtistsOverall.map(x=>x.name),["Synthetic Band"]);
  assert.equal(data.myCreations.overall[0].playcount,25);
  assert.equal(data.artistCounts.overall["synthetic creator"],25);
  assert.equal(data.meta.artistCountsComplete,true);
  assert.equal(data.meta.indexes.artistsOverall.entities,2);
});
