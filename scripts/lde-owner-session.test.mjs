// LDE.6 owner session and reviewed owner client: isolation from Spotify and
// the Companion credentials, no persistence of private responses, cache
// invalidation on sign-out and change of owner, a closed read-only
// allowlist. Synthetic tokens and responses only, against a fake fetch.

import test from "node:test";
import assert from "node:assert/strict";
import { createOwnerAuth, OWNER_SESSION_KEY } from "../js/lde/owner-auth.js";
import { createOwnerClient, READ_RPCS } from "../js/lde/owner-client.js";

function memoryStorage(name, log) {
  const m = new Map();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { log?.push([name, k]); m.set(k, String(v)); },
    removeItem: (k) => m.delete(k),
    keys: () => [...m.keys()],
    raw: m,
  };
}

const URL = "https://project.example.invalid";
const KEY = "sb_publishable_test";

/** Fake Supabase Auth + PostgREST. */
function fakeServer({ users = { "owner@example.invalid": "user-a", "other@example.invalid": "user-b" } } = {}) {
  const requests = [];
  let n = 0;
  const session = (uid) => ({ access_token: `access-${uid}-${++n}`, refresh_token: `refresh-${uid}-${n}`, expires_in: 3600, user: { id: uid } });
  const refreshOwner = new Map();
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, init, body });
    const json = (status, value) => ({ ok: status < 300, status, json: async () => value });
    if (url.endsWith("/auth/v1/otp")) return json(200, {});
    if (url.endsWith("/auth/v1/verify")) {
      const uid = users[body.email];
      if (!uid || body.token !== "123456") return json(403, { msg: "bad" });
      const s = session(uid); refreshOwner.set(s.refresh_token, uid); return json(200, s);
    }
    if (url.includes("/auth/v1/token?grant_type=refresh_token")) {
      const uid = refreshOwner.get(body.refresh_token);
      if (!uid) return json(400, {});
      const s = session(uid); refreshOwner.set(s.refresh_token, uid); return json(200, s);
    }
    if (url.includes("/auth/v1/logout")) return { ok: true, status: 204, json: async () => null };
    const m = /\/rest\/v1\/rpc\/(\w+)$/.exec(url);
    if (m) {
      const who = /access-(user-\w)-/.exec(init.headers.Authorization)?.[1];
      if (!who) return json(401, { message: "JWT invalid" });
      if (m[1] === "lde_top" && body.p_period === "bad") return json(400, { code: "22023", message: "lde_bad_period" });
      return json(200, { fn: m[1], owner: who, args: body });
    }
    return json(404, {});
  };
  return { fetch, requests };
}

function setup() {
  const writes = [];
  const session = memoryStorage("session", writes);
  const local = memoryStorage("local", writes);
  // Other credentials of the app, which must never be touched or sent.
  local.setItem("lm_spotify_tokens", JSON.stringify({ accessToken: "spotify-secret", refreshToken: "spotify-refresh" }));
  local.setItem("lm_relay_read_secret", "lmr_relay_secret");
  local.setItem("lm_github", "github_pat_secret");
  writes.length = 0;
  const server = fakeServer();
  let t = 1_000_000;
  const now = () => t;
  const auth = createOwnerAuth({ fetch: server.fetch, storage: session, url: URL, anonKey: KEY, now });
  const client = createOwnerClient({ auth, fetch: server.fetch, url: URL, anonKey: KEY, now });
  return { auth, client, server, session, local, writes, advance: (ms) => { t += ms; } };
}

test("one-time code sign-in: no account creation, the refresh token in this tab's sessionStorage only, the access token in memory", async () => {
  const { auth, server, session, local, writes } = setup();
  await auth.requestCode(" owner@example.invalid ");
  assert.deepEqual(server.requests[0].body, { email: "owner@example.invalid", create_user: false });
  await assert.rejects(auth.requestCode("not-an-email"), { code: "bad_email" });
  await assert.rejects(auth.verifyCode("owner@example.invalid", "000000"), { code: "rejected" });
  const uid = await auth.verifyCode("owner@example.invalid", "123 456");
  assert.equal(uid, "user-a");
  assert.deepEqual(session.keys(), [OWNER_SESSION_KEY]);
  const stored = JSON.parse(session.getItem(OWNER_SESSION_KEY));
  assert.deepEqual(Object.keys(stored).sort(), ["refreshToken", "userId"], "no access token is stored");
  assert.deepEqual(writes.map(([s]) => s), ["session"], "nothing written to localStorage");
  assert.equal(local.getItem("lm_spotify_tokens"), JSON.stringify({ accessToken: "spotify-secret", refreshToken: "spotify-refresh" }));
  for (const r of server.requests) {
    const sent = JSON.stringify(r);
    assert.doesNotMatch(sent, /spotify-secret|spotify-refresh|lmr_relay_secret|github_pat_secret/, "no other credential is ever sent");
    assert.equal(r.init.cache, "no-store");
    assert.equal(r.init.credentials, "omit");
  }
});

test("the client sends only the owner's bearer token, never caches to storage, refreshes before expiry", async () => {
  const { auth, client, server, session, local, writes, advance } = setup();
  await assert.rejects(client.call("lde_stats", { p_grain: "all" }), { code: "signed_out" });
  await auth.verifyCode("owner@example.invalid", "123456");
  writes.length = 0;
  const r = await client.call("lde_stats", { p_grain: "all" });
  assert.deepEqual(r, { fn: "lde_stats", owner: "user-a", args: { p_grain: "all" } });
  const req = server.requests.at(-1);
  assert.equal(req.url, `${URL}/rest/v1/rpc/lde_stats`);
  assert.match(req.init.headers.Authorization, /^Bearer access-user-a-/);
  assert.equal(req.init.headers.apikey, KEY);
  assert.equal(req.init.cache, "no-store");
  assert.equal(req.init.credentials, "omit");
  assert.deepEqual(writes, [], "a response is never written to any storage");
  assert.deepEqual(session.keys(), [OWNER_SESSION_KEY]);
  assert.ok(!local.keys().some((k) => /lde/.test(k)));
  // Served from memory the second time.
  const before = server.requests.length;
  await client.call("lde_stats", { p_grain: "all" });
  assert.equal(server.requests.length, before);
  assert.equal(client.cachedEntries, 1);
  // A fresh read skips the cache.
  const n0 = server.requests.length;
  await client.stats("all", { fresh: true });
  assert.equal(server.requests.length, n0 + 1);
  // Status is never cached (it is how a new projection is noticed).
  await client.call("lde_projection_status");
  await client.call("lde_projection_status");
  assert.equal(server.requests.filter((x) => x.url.endsWith("lde_projection_status")).length, 2);
  // Near expiry the session is refreshed first.
  advance(3600_000 - 30_000);
  client.invalidate();
  await client.call("lde_stats", { p_grain: "all" });
  assert.ok(server.requests.some((x) => x.url.includes("grant_type=refresh_token")));
  assert.ok(server.requests.at(-1).init.headers.Authorization.startsWith("Bearer access-user-a-"));
});

test("a closed, read-only allowlist: no projection writes, affinity, import or delete RPCs", async () => {
  const { auth, client, server } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  assert.deepEqual([...READ_RPCS].sort(), ["lde_artist_tracks_around", "lde_coverage_report", "lde_listening_history", "lde_projection_status", "lde_similarity_hidden_read", "lde_similarity_read", "lde_stats", "lde_top", "lde_weekly_artist_series", "lde_wrapped"]);
  const before = server.requests.length;
  for (const fn of ["lde_affinity_projection", "lde_projection_start", "lde_projection_step", "lde_habits",
    "lde_export_page", "lde_delete_all", "lde_import_begin", "read_playback", "lde_device_upload", "lde_similarity_put", "lde_similarity_hide"])
    await assert.rejects(client.call(fn, {}), { code: "rpc_not_allowed" }, fn);
  assert.equal(server.requests.length, before, "refused before any request");
  await assert.rejects(client.top("artist", "bad", 10), { code: "bad_period" }, "server codes only, without the lde_ prefix");
  // The typed reads map to the allowlisted RPCs with named arguments.
  assert.deepEqual(await client.top("track", "2024", 5), { fn: "lde_top", owner: "user-a", args: { p_kind: "track", p_period: "2024", p_limit: 5 } });
  const byTime = await client.top("track", "2024", 5, { order: "ms" });
  assert.deepEqual(byTime.args, { p_kind: "track", p_period: "2024", p_limit: 5, p_order: "ms" });
  assert.deepEqual((await client.top("track", "2024", 5)).args, { p_kind: "track", p_period: "2024", p_limit: 5 });
  assert.throws(() => client.top("track", "2024", 5, { order: "unknown" }), { code: "bad_order" });
  assert.deepEqual((await client.stats("week")).args, { p_grain: "week" });
  assert.equal((await client.coverage()).fn, "lde_coverage_report");
  assert.equal((await client.status()).fn, "lde_projection_status");
  assert.equal((await client.similarityEntries()).fn, "lde_similarity_read");
  assert.equal((await client.hiddenSuggestions()).fn, "lde_similarity_hidden_read");
  assert.deepEqual((await client.tracksAround(["solstafir"], "2026-06-18")).args, { p_artists: ["solstafir"], p_night: "2026-06-18", p_limit: 300 });
  assert.deepEqual((await client.hideSuggestion("rec-podiuminfo-123","2027-01-15",true)).args, {p_event_id:"rec-podiuminfo-123",p_end_date:"2027-01-15",p_hidden:true});
  await assert.rejects(client.hideSuggestion("invalid","2027-01-15",true),{code:"bad_suggestion"});
  assert.deepEqual((await client.weeklySeries(200, 50)).args, { p_cursor: 200, p_limit: 50 });
  // LDE.7: Wrapped, the year list and one year.
  assert.deepEqual(await client.wrapped(), { fn: "lde_wrapped", owner: "user-a", args: { p_year: null } });
  assert.deepEqual((await client.wrapped(2024)).args, { p_year: 2024 });
});

test("sign-out revokes, forgets the session and drops every cached response", async () => {
  const { auth, client, server, session } = setup();
  const changes = [];
  auth.onChange((u) => changes.push(u));
  await auth.verifyCode("owner@example.invalid", "123456");
  await client.call("lde_top", { p_kind: "artist", p_period: "all", p_limit: 10 });
  assert.equal(client.cachedEntries, 1);
  await auth.signOut();
  assert.equal(client.cachedEntries, 0);
  assert.deepEqual(session.keys(), []);
  assert.equal(auth.isSignedIn(), false);
  assert.deepEqual(changes, ["user-a", null]);
  const logout = server.requests.find((r) => r.url.includes("/auth/v1/logout"));
  assert.match(logout.init.headers.Authorization, /^Bearer access-user-a-/);
  await assert.rejects(client.call("lde_top", { p_kind: "artist", p_period: "all", p_limit: 10 }), { code: "signed_out" });
});

test("a different owner signing in never sees the previous owner's cached responses", async () => {
  const { auth, client } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  const a = await client.call("lde_stats", { p_grain: "all" });
  assert.equal(a.owner, "user-a");
  await auth.verifyCode("other@example.invalid", "123456");
  const b = await client.call("lde_stats", { p_grain: "all" });
  assert.equal(b.owner, "user-b", "not served from user-a's cache");
});

test("a response arriving after sign-out is discarded, not cached", async () => {
  const { auth, server } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowFetch = async (url, init) => { if (url.includes("/rest/v1/")) await gate; return server.fetch(url, init); };
  const client = createOwnerClient({ auth, fetch: slowFetch, url: URL, anonKey: KEY });
  await auth.verifyCode("owner@example.invalid", "123456");
  const pending = client.call("lde_stats", { p_grain: "year" });
  await new Promise((r) => setImmediate(r));
  await auth.signOut();
  release();
  await assert.rejects(pending, { code: "superseded" });
  assert.equal(client.cachedEntries, 0);
});

test("a rejected refresh signs the owner out; a timeout is a code, not a hang", async () => {
  const { auth, session, server } = setup();
  await auth.verifyCode("owner@example.invalid", "123456");
  session.setItem(OWNER_SESSION_KEY, JSON.stringify({ userId: "user-a", refreshToken: "revoked" }));
  const fresh = createOwnerAuth({ fetch: async (u, i) => (u.includes("refresh_token") ? { ok: false, status: 401, json: async () => ({}) } : server.fetch(u, i)),
    storage: session, url: URL, anonKey: KEY });
  await assert.rejects(fresh.getAccessToken(), { code: "rejected" });
  assert.equal(fresh.isSignedIn(), false);
  const auth2 = { ownerId: () => "user-a", getAccessToken: async () => "access-user-a-1", onChange: () => () => {} };
  const hanging = createOwnerClient({ auth: auth2, url: URL, anonKey: KEY, timeoutMs: 20,
    fetch: (_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
  await assert.rejects(hanging.call("lde_stats", { p_grain: "all" }), { code: "timeout" });
});
