// LDE.6 hardening regressions: owner-session concurrency, projection
// consistency across parallel reads, and truncated indexes. Synthetic tokens,
// synthetic projections and a fake fetch only.

import test from "node:test";
import assert from "node:assert/strict";
import { createOwnerAuth, OWNER_SESSION_KEY } from "../js/lde/owner-auth.js";
import { createOwnerClient } from "../js/lde/owner-client.js";
import { createLdeProvider, sameProjection } from "../js/listening-data/lde-provider.js";
import { createListeningDataController } from "../js/listening-data/index.js";
import { ldeToIdentity, indexInfo, LIMITS } from "../js/listening-data/lde-adapters.js";
import { compareListening } from "../js/listening-data/parity.js";
import { snapshotDataset } from "../js/listening-data/snapshot-provider.js";

const URL = "https://project.example.invalid";
const KEY = "sb_publishable_test";
const tick = () => new Promise((r) => setImmediate(r));

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), raw: m };
}

/** A gate: requests matching `match` wait until released (in any order). */
function gates() {
  const waiting = [];
  return {
    hold(match) { const g = { match, released: false, open: null }; g.promise = new Promise((r) => { g.open = r; }); waiting.push(g); return g; },
    async pass(url, body) {
      const g = waiting.find((x) => !x.taken && x.match(url, body));
      if (g) { g.taken = true; await g.promise; }
    },
  };
}

/**
 * Fake Supabase: Auth (verify, refresh, logout) and PostgREST read RPCs whose
 * meta names the projection that is current WHEN THE RESPONSE IS MADE.
 */
function fakeSupabase({ users = { "owner@example.invalid": "user-a", "other@example.invalid": "user-b" } } = {}) {
  let n = 0;
  const refreshOwner = new Map();
  const revoked = new Set();
  const g = gates();
  const state = { run: { build_id: 7, run_id: 3, projection_hash: "h3" }, artists: 12, rejectRefresh: false };
  const session = (uid) => ({ access_token: `access-${uid}-${++n}`, refresh_token: `refresh-${uid}-${n}`, expires_in: 3600, user: { id: uid } });
  const rpcLog = [];
  const json = (status, value) => ({ ok: status < 300, status, json: async () => value });
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    await g.pass(url, body);
    if (url.endsWith("/auth/v1/verify")) {
      const uid = users[body.email];
      if (!uid || body.token !== "123456") return json(403, {});
      const s = session(uid); refreshOwner.set(s.refresh_token, uid); return json(200, s);
    }
    if (url.includes("grant_type=refresh_token")) {
      const uid = refreshOwner.get(body.refresh_token);
      if (state.rejectRefresh || !uid || revoked.has(body.refresh_token)) return json(401, {});
      const s = session(uid); refreshOwner.set(s.refresh_token, uid); return json(200, s);
    }
    if (url.includes("/auth/v1/logout")) return { ok: true, status: 204, json: async () => null };
    const m = /\/rest\/v1\/rpc\/(\w+)$/.exec(url);
    if (!m) return json(404, {});
    const who = /access-(user-\w)-(\d+)/.exec(init.headers.Authorization);
    if (!who) return json(401, { message: "JWT invalid" });
    const run = { ...state.run };
    const meta = { build_id: run.build_id, projection_run_id: run.run_id, projection_hash: run.projection_hash, timezone: "UTC",
      computed_at: "2026-12-08T10:00:00.000Z", needs_rebuild: false, cross_source_reconciled: false, caveats: [] };
    rpcLog.push({ fn: m[1], owner: who[1], token: who[0], run: run.run_id });
    const plays = (i) => (run.run_id * 100) - i;   // each run gives different numbers
    switch (m[1]) {
      case "lde_projection_status":
        return json(200, { active_build_id: run.build_id, ready: true,
          runs: [{ run_id: run.run_id, build_id: run.build_id, timezone: "UTC", status: "complete", projection_hash: run.projection_hash, completed_at: meta.computed_at }] });
      case "lde_stats":
        return json(200, body.p_grain === "all"
          ? { rows: [{ period: "all", plays: run.run_id * 1000, source_asserted: run.run_id * 1000, listening_ms_measured: 0, share_measured: 0 }], meta, owner: who[1], token: who[0] }
          : { rows: [{ period: "2025", plays: run.run_id * 1000 }], meta, owner: who[1], token: who[0] });
      case "lde_top": {
        const total = body.p_kind === "artist" ? state.artists : 12;
        const items = Array.from({ length: Math.min(total, body.p_limit) }, (_, i) => ({ rank: i + 1, name: `Artist ${i}`, artist: `Artist ${i}`, plays: plays(i) }));
        return json(200, { kind: body.p_kind, period: body.p_period, entities: total, items, meta });
      }
      case "lde_coverage_report":
        return json(200, { sources: { lastfm_export: { first_day: "2015-01-01", last_day: "2026-12-01", gap_months: [], plays: run.run_id * 1000 } }, months_with_multiple_sources: [], meta });
      default: return json(404, {});
    }
  };
  return { fetch, state, gates: g, rpcLog, revoked };
}

function setup({ ttlMs } = {}) {
  const server = fakeSupabase();
  const storage = memoryStorage();
  let t = 1_000_000;
  const now = () => t;
  const auth = createOwnerAuth({ fetch: server.fetch, storage, url: URL, anonKey: KEY, now });
  const client = createOwnerClient({ auth, fetch: server.fetch, url: URL, anonKey: KEY, now, ...(ttlMs ? { ttlMs } : {}) });
  const events = [];
  auth.onChange((u) => events.push(u));
  return { server, storage, auth, client, events, advance: (ms) => { t += ms; } };
}
const stored = (storage) => JSON.parse(storage.getItem(OWNER_SESSION_KEY) || "null");

// ------------------------------------------------------------ 1. session concurrency

test("a late verify from an earlier attempt never replaces the newer session", async () => {
  const { server, storage, auth, events } = setup();
  const slow = server.gates.hold((url, b) => url.endsWith("/verify") && b.email === "owner@example.invalid");
  const first = auth.verifyCode("owner@example.invalid", "123456");     // owner A, held
  const second = await auth.verifyCode("other@example.invalid", "123456"); // owner B, completes
  assert.equal(second, "user-b");
  slow.open();
  await assert.rejects(first, { code: "superseded" });
  assert.equal(stored(storage).userId, "user-b", "the late response did not overwrite storage");
  assert.equal(auth.ownerId(), "user-b");
  assert.deepEqual(events, ["user-b"], "no event for the superseded attempt");
});

test("a verify that completes after sign-out stores and announces nothing", async () => {
  const { server, storage, auth, events } = setup();
  const slow = server.gates.hold((url) => url.endsWith("/verify"));
  const pending = auth.verifyCode("owner@example.invalid", "123456");
  await tick();
  await auth.signOut();
  slow.open();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(storage.getItem(OWNER_SESSION_KEY), null);
  assert.equal(auth.isSignedIn(), false);
  assert.deepEqual(events, []);
});

test("a late refresh from an earlier session never overwrites a newer sign-in of the same owner", async () => {
  const { server, storage, auth, advance } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  advance(3600_000);                                   // access token expired: next call refreshes
  const slow = server.gates.hold((url) => url.includes("grant_type=refresh_token"));
  const pending = auth.getAccessToken();
  await tick();
  await auth.signOut();
  await auth.verifyCode("owner@example.invalid", "123456");   // same owner, new session
  const fresh = stored(storage).refreshToken;
  const freshToken = await auth.getAccessToken();
  slow.open();
  await assert.rejects(pending, { code: "superseded" }, "the caller of the old session gets no token");
  assert.equal(stored(storage).refreshToken, fresh, "the late refresh did not replace the new refresh token");
  assert.equal(await auth.getAccessToken(), freshToken, "nor the new access token");
});

test("a late refresh rejection from an earlier session does not sign the new session out", async () => {
  const { server, storage, auth, events, advance } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  advance(3600_000);
  server.state.rejectRefresh = true;
  const slow = server.gates.hold((url) => url.includes("grant_type=refresh_token"));
  const pending = auth.getAccessToken();
  await tick();
  await auth.verifyCode("owner@example.invalid", "123456");   // re-login while the refresh is in flight
  slow.open();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(auth.isSignedIn(), true, "still signed in");
  assert.ok(stored(storage).refreshToken);
  assert.deepEqual(events, ["user-a", "user-a"], "only the two sign-ins were announced, no sign-out");
});

test("a late refresh after sign-out does not revive the session", async () => {
  const { server, storage, auth, advance } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  advance(3600_000);
  const slow = server.gates.hold((url) => url.includes("grant_type=refresh_token"));
  const pending = auth.getAccessToken();
  await tick();
  await auth.signOut();
  slow.open();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(storage.getItem(OWNER_SESSION_KEY), null);
  assert.equal(await auth.getAccessToken(), null);
});

test("an in-flight read is discarded across sign-out and re-login by the SAME owner, and never cached", async () => {
  const { server, auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  const epoch1 = auth.epoch();
  const slow = server.gates.hold((url) => url.endsWith("/lde_stats"));
  const pending = client.stats("year");
  await tick(); await tick();
  await auth.signOut();
  await auth.verifyCode("owner@example.invalid", "123456");
  assert.notEqual(auth.epoch(), epoch1, "a new session is a new epoch, same owner or not");
  slow.open();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(client.cachedEntries, 0, "the old session's response is not cached");
  const before = server.rpcLog.length;
  const again = await client.stats("year");
  assert.equal(server.rpcLog.length, before + 1, "read again under the new session");
  assert.match(again.token, /access-user-a-2/, "with the new session's token");
});

test("re-login without sign-out also discards in-flight reads and the cache", async () => {
  const { server, auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  await client.stats("year");
  assert.equal(client.cachedEntries, 1);
  const slow = server.gates.hold((url) => url.endsWith("/lde_top"));
  const pending = client.top("artist", "all", 10);
  await tick(); await tick();
  await auth.verifyCode("owner@example.invalid", "123456");
  assert.equal(client.cachedEntries, 0, "a new sign-in drops the cache");
  slow.open();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(client.cachedEntries, 0);
});

test("a response requested before invalidate() is returned but not cached", async () => {
  const { server, auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  const slow = server.gates.hold((url) => url.endsWith("/lde_top"));
  const pending = client.top("artist", "all", 10);
  await tick(); await tick();
  client.invalidate();
  slow.open();
  await pending;
  assert.equal(client.cachedEntries, 0);
});

test("the controller ignores a load superseded by a new session", async () => {
  let view = "untouched";
  const provider = { load: async () => ({ source: "lde", state: "error", error: "superseded", capabilities: new Set(), quality: { notes: [] } }) };
  const c = createListeningDataController({ mode: "lde", provider, auth: { onChange: () => () => {} }, onChange: (v) => { view = v; } });
  c.setSnapshot({ meta: { lastUpdated: "2026-01-01" }, profile: {} }, null);
  await c.refresh();
  assert.equal(view, "untouched");
  assert.equal(c.report, null, "no report from a superseded session");
});

// ------------------------------------------------------------ 2. projection consistency

test("the client never returns or caches a response from another projection", async () => {
  const { server, auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  const p3 = { build_id: 7, projection_run_id: 3, projection_hash: "h3" };
  await client.stats("year", { projection: p3 });
  assert.equal(client.cachedEntries, 1);
  server.state.run = { build_id: 7, run_id: 4, projection_hash: "h4" };
  const p4 = { build_id: 7, projection_run_id: 4, projection_hash: "h4" };
  // The cached entry belongs to run 3: it is not served for run 4.
  const r = await client.stats("year", { projection: p4 });
  assert.equal(r.meta.projection_run_id, 4);
  // A response from run 4 when run 3 is expected: refused, not cached.
  await assert.rejects(client.top("artist", "all", 5, { projection: p3 }), { code: "projection_mismatch" });
  assert.equal(client.cachedEntries, 1, "only the run-4 stats are cached");
  // Hash alone differing (same build and run) is also a mismatch.
  await assert.rejects(client.coverage({ projection: { ...p4, projection_hash: "other" } }), { code: "projection_mismatch" });
});

test("sameProjection requires the same build, run and hash on every response", () => {
  const e = { build_id: 7, projection_run_id: 3, projection_hash: "h3" };
  const ok = { meta: { build_id: 7, projection_run_id: 3, projection_hash: "h3" } };
  assert.equal(sameProjection([ok, ok], e), true);
  assert.equal(sameProjection([ok, { meta: { ...ok.meta, build_id: 8 } }], e), false);
  assert.equal(sameProjection([ok, { meta: { ...ok.meta, projection_run_id: 4 } }], e), false);
  assert.equal(sameProjection([ok, { meta: { ...ok.meta, projection_hash: "h4" } }], e), false);
  assert.equal(sameProjection([ok, {}], e), false, "a response without meta is not trusted");
  assert.equal(sameProjection([ok], { ...e, projection_hash: null }), false);
});

test("a projection that completes between the status and the reads is never rendered mixed: one retry, then consistent", async () => {
  const { server, auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  // Warm the cache with run 3.
  const provider = createLdeProvider({ client, isSignedIn: () => auth.isSignedIn() });
  const first = await provider.load({ now: new Date("2026-12-08T12:00:00Z") });
  assert.equal(first.state, "ok");
  assert.equal(first.quality.provenance.projectionHash, "h3");
  // Run 4 completes after the status read but while the reads are running:
  // half of the reads answer from run 3 (cached or early), half from run 4.
  const hold = server.gates.hold((url) => url.endsWith("/lde_stats"));
  const loading = provider.load({ now: new Date("2026-12-08T12:00:00Z") });
  await tick(); await tick();
  server.state.run = { build_id: 7, run_id: 4, projection_hash: "h4" };
  hold.open();
  const ds = await loading;
  assert.equal(ds.state, "ok");
  assert.equal(ds.quality.provenance.projectionHash, "h4", "the retry read everything from the new run");
  assert.equal(ds.quality.provenance.runId, 4);
  assert.equal(ds.identity.profile.totalScrobbles, 4000, "totals from run 4");
  assert.equal(ds.identity.topArtistsOverall[0].playcount, 400, "rankings from run 4, not run 3 (300)");
  assert.equal(ds.years[0].plays, 4000);
});

test("a projection that keeps changing during the reads gives 'projecting', never a mixed dataset", async () => {
  const runs = [3, 4, 5, 6];
  let i = 0;
  const meta = (r) => ({ build_id: 7, projection_run_id: r, projection_hash: `h${r}` });
  let invalidated = 0;
  // Status reports run N; the reads already answer from run N+1.
  const client = {
    invalidate() { invalidated++; },
    status: async () => { const r = runs[i++]; return { active_build_id: 7, ready: true, runs: [{ run_id: r, build_id: 7, status: "complete", projection_hash: `h${r}`, timezone: "UTC" }] }; },
    stats: async () => ({ rows: [{ period: "all", plays: 10 }], meta: meta(runs[i]) }),
    top: async () => ({ entities: 1, items: [{ name: "A", plays: 10 }], meta: meta(runs[i]) }),
    coverage: async () => ({ sources: {}, meta: meta(runs[i]) }),
  };
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.state, "projecting");
  assert.equal(ds.identity, null, "nothing to render");
  assert.equal(invalidated, 2, "the cache was dropped after each mixed attempt");
  // In the app the snapshot stays on screen.
  let view = "unchanged";
  const c = createListeningDataController({ mode: "lde", provider: { load: async () => ds }, auth: { onChange: () => () => {} }, onChange: (v) => { view = v; } });
  c.setSnapshot({ meta: { lastUpdated: "2026-01-01" }, profile: {} }, null);
  const v = await c.refresh();
  assert.equal(v.sections.hero, "snapshot");
  assert.ok(v.notes.some((n) => /projecting/.test(n)));
});

test("a read answering for another projection is caught by the provider even if a client does not check", async () => {
  const calls = { status: 0 };
  const m3 = { build_id: 7, projection_run_id: 3, projection_hash: "h3" };
  const client = {
    status: async () => { calls.status++; return { active_build_id: 7, ready: true, runs: [{ run_id: 3, build_id: 7, status: "complete", projection_hash: "h3", timezone: "UTC" }] }; },
    stats: async () => ({ rows: [{ period: "all", plays: 10 }], meta: m3 }),
    top: async (kind) => ({ entities: 1, items: [{ name: "A", plays: 10 }], meta: kind === "track" ? { ...m3, build_id: 8 } : m3 }),
    coverage: async () => ({ sources: {}, meta: m3 }),
  };
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.state, "projecting");
  assert.equal(calls.status, 2, "status read again before the one retry");
});

test("the run the reads use is the LATEST complete run of the active build", async () => {
  const seen = [];
  const m = (r) => ({ build_id: 7, projection_run_id: r, projection_hash: `h${r}` });
  const client = {
    status: async () => ({ active_build_id: 7, ready: true, runs: [
      { run_id: 3, build_id: 7, status: "complete", projection_hash: "h3", timezone: "UTC" },
      { run_id: 5, build_id: 7, status: "complete", projection_hash: "h5", timezone: "UTC" },
      { run_id: 6, build_id: 6, status: "complete", projection_hash: "h6", timezone: "UTC" }] }),
    stats: async (g, o) => { seen.push(o.projection); return { rows: [{ period: "all", plays: 10 }], meta: m(5) }; },
    top: async (k, p, l, o) => { seen.push(o.projection); return { entities: 1, items: [{ name: "A", plays: 10 }], meta: m(5) }; },
    coverage: async (o) => { seen.push(o.projection); return { sources: {}, meta: m(5) }; },
  };
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.state, "ok");
  assert.ok(seen.length === 7 && seen.every((p) => p.projection_run_id === 5 && p.build_id === 7 && p.projection_hash === "h5"));
});

// ------------------------------------------------------------ 3. truncated indexes

const meta = { build_id: 7, projection_run_id: 3, projection_hash: "h3", computed_at: "2026-12-08T10:00:00.000Z", timezone: "UTC" };
const ranking = (n, total, first = 5000) => ({ entities: total, items: Array.from({ length: n }, (_, i) => ({ name: `Artist ${i}`, artist: `Artist ${i}`, plays: first - i * 5 })), meta });

test("indexInfo: truncated or unknown sizes are never complete, and carry the floor", () => {
  assert.deepEqual(indexInfo(ranking(500, 900)), { complete: false, indexed: 500, entities: 900, floor: 5000 - 499 * 5 });
  assert.deepEqual(indexInfo(ranking(12, 12)), { complete: true, indexed: 12, entities: 12, floor: null });
  assert.equal(indexInfo({ items: [{ name: "A", plays: 1 }], meta }).complete, false, "entities missing: not complete");
  assert.equal(indexInfo({ entities: "x", items: [], meta }).complete, false);
  assert.equal(indexInfo(null).complete, false);
  assert.deepEqual(indexInfo({ entities: 0, items: [], meta }), { complete: true, indexed: 0, entities: 0, floor: null });
});

test("a truncated vault index never implies zero plays or complete counts", () => {
  const r = {
    statsAll: { rows: [{ plays: 100000 }], meta }, topArtists: ranking(LIMITS.index, 900), topArtistsMonth: ranking(8, 8, 50),
    topTracks: ranking(LIMITS.index, 4000), topAlbums: ranking(8, 20), coverage: { sources: {} }, meta, monthKey: "2026-12",
  };
  const id = ldeToIdentity(r);
  assert.equal(id.meta.artistCountsComplete, false, "the overall index is truncated: not complete");
  assert.equal(id.meta.indexes.artistsOverall.complete, false);
  assert.equal(id.meta.indexes.artistsOverall.entities, 900);
  assert.equal(id.meta.indexes.artistsMonth.complete, true);
  assert.equal(id.meta.artistTracksComplete, false, "per-artist tracks come from a truncated ranking");
  assert.equal(Object.hasOwn(id.artistCounts.overall, "artist 600"), false, "an artist beyond the index has no count at all (not 0)");
  // Complete on both: absence is zero, and flagged so.
  const full = ldeToIdentity({ ...r, topArtists: ranking(12, 12), topTracks: ranking(12, 12) });
  assert.equal(full.meta.artistCountsComplete, true);
  assert.equal(full.meta.artistTracksComplete, true);
});

test("parity: an artist missing from a truncated vault index is unknown, never 0 or a mismatch; a bound can still prove a difference", () => {
  const snapIdentity = {
    meta: { lastUpdated: "2026-11-30T00:00:00Z", artistCountsComplete: true },
    profile: { totalScrobbles: 100000 },
    artistCounts: { overall: { "artist 0": 5000, "beyond small": 2000, "beyond big": 9000 } },
    topArtistsOverall: [], topTracks: [],
  };
  const snap = snapshotDataset(snapIdentity, { artists: {} });
  const vaultIdentity = ldeToIdentity({ statsAll: { rows: [{ plays: 100000 }], meta }, topArtists: ranking(500, 900, 5000),
    topArtistsMonth: ranking(8, 8), topTracks: ranking(12, 12), topAlbums: ranking(0, 0), coverage: { sources: {} }, meta, monthKey: "2026-12" });
  // floor = 5000 - 499*5 = 2505: "beyond small" (2000) may be just outside; "beyond big" (9000) cannot be.
  const lde = { source: "lde", state: "ok", identity: vaultIdentity, years: [], quality: { crossSourceReconciled: false, coverage: { sources: { lastfm_export: {} } }, provenance: null } };
  const report = compareListening(snap, lde, { now: new Date("2026-12-08T00:00:00Z") });
  const check = report.checks.find((c) => c.id === "artist_counts");
  const row = (k) => check.detail.rows.find((x) => x.artist === k);
  assert.equal(row("artist 0").verdict, "match");
  assert.equal(row("beyond small").vault, null, "unknown, not 0");
  assert.equal(row("beyond small").vaultAtMost, 2505);
  assert.equal(row("beyond small").verdict, "unknown");
  assert.equal(row("beyond big").verdict, "differs", "above the index floor: the vault cannot have that many");
  assert.equal(check.detail.indexComplete, false);
  assert.equal(check.verdict, "differs");
  // Without the provable difference the check is incomplete, not a match and not a mismatch.
  delete snapIdentity.artistCounts.overall["beyond big"];
  const r2 = compareListening(snapshotDataset(snapIdentity, { artists: {} }), lde, { now: new Date() });
  assert.equal(r2.checks.find((c) => c.id === "artist_counts").verdict, "incomplete");
  assert.notEqual(r2.overall, "candidate");
});
