// Listening Vault sign-in with Supabase's default Magic Link (PKCE). A fake
// Supabase Auth server, fake tabs (location, history, sessionStorage) and a
// shared localStorage. Synthetic addresses and tokens only.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createOwnerAuth, OWNER_SESSION_KEY, LINK_TTL_MS } from "../js/lde/owner-auth.js";
import { REMEMBERED_KEY, STANDALONE_PENDING_KEY, SIGNOUT_KEY } from "../js/lde/owner-browser-state.js";
import {
  captureVaultAuthCallback, takeHandoff, handoffWaiting, sweepHandoff, callbackUrl, landingStatus, reportHandoffResult,
  CALLBACK_PARAM, PENDING_KEY, REQUEST_KEY, HANDOFF_KEY, RESULT_KEY, HANDOFF_TTL_MS, CALLBACK_TEXT,
} from "../js/lde/auth-callback.js";

const URL_ = "https://project.example.invalid";
const KEY = "sb_publishable_test";
const SITE = "https://owner.example.invalid/concerts/";
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), raw: m };
}

/** A browser tab at `href`: location, history (records every URL) and its own sessionStorage. */
function tab(href = SITE) {
  const history = { urls: [], replaceState(_s, _t, u) { this.urls.push(u); setHref(new URL(u, loc.href).href); } };
  const loc = {};
  const setHref = (h) => { const u = new URL(h); Object.assign(loc, { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash }); };
  setHref(href);
  return { loc, history, session: memoryStorage(), go(h) { setHref(h); } };
}

/** Fake Supabase Auth: PKCE magic links, the numeric code, refresh. */
function fakeAuthServer({ users = { "owner@example.invalid": "user-a", "other@example.invalid": "user-b" } } = {}) {
  const requests = [];
  const flows = new Map(); // auth code -> { uid, challenge, used }
  const links = [];        // what the email would contain: { email, redirectTo, challenge }
  const refreshTokens = new Map();
  let n = 0;
  const session = (uid) => {
    const value = { access_token: `access-${uid}-${++n}`, refresh_token: `refresh-${uid}-${n}`, expires_in: 3600, user: { id: uid } };
    refreshTokens.set(value.refresh_token, uid);
    return value;
  };
  const fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, init, body });
    const json = (status, value) => ({ ok: status < 300, status, json: async () => value });
    const u = new URL(url);
    if (u.pathname.endsWith("/auth/v1/otp")) {
      if (users[body.email]) links.push({ email: body.email, redirectTo: u.searchParams.get("redirect_to"), challenge: body.code_challenge });
      return json(200, {});
    }
    if (u.pathname.endsWith("/auth/v1/token") && u.searchParams.get("grant_type") === "pkce") {
      const f = flows.get(body.auth_code);
      if (!f || f.used) return json(404, { msg: "invalid flow state" });
      f.used = true;   // single use, whatever the verifier
      if (b64url(createHash("sha256").update(body.code_verifier).digest()) !== f.challenge) return json(400, { msg: "code challenge does not match" });
      return json(200, session(f.uid));
    }
    if (u.searchParams.get("grant_type") === "refresh_token") {
      const uid = refreshTokens.get(body.refresh_token);
      if (!uid) return json(400, { error_code: "refresh_token_already_used" });
      refreshTokens.delete(body.refresh_token);
      return json(200, session(uid));
    }
    if (u.pathname.endsWith("/auth/v1/verify")) {
      const uid = users[body.email];
      return uid && body.token === "123456" ? json(200, session(uid)) : json(403, {});
    }
    if (u.pathname.endsWith("/auth/v1/logout")) return { ok: true, status: 204, json: async () => null };
    return json(404, {});
  };
  return {
    fetch, requests, links,
    /** The owner clicks the latest link: /verify redirects to redirect_to with ?code= (PKCE). */
    click(i = links.length - 1) {
      const l = links[i];
      const code = `pkce-${randomBytes(12).toString("hex")}`;
      flows.set(code, { uid: users[l.email], challenge: l.challenge, used: false });
      const r = new URL(l.redirectTo);
      r.searchParams.set("code", code);
      return r.href;
    },
    /** An attacker's own valid code (their account, their challenge). */
    foreignCode() {
      const code = `pkce-${randomBytes(12).toString("hex")}`;
      flows.set(code, { uid: "user-b", challenge: b64url(createHash("sha256").update("attacker-verifier").digest()), used: false });
      return code;
    },
  };
}

function setup() {
  const server = fakeAuthServer();
  const local = memoryStorage();
  local.setItem("lm_spotify_tokens", "spotify-secret");
  local.setItem("lm_relay_read_secret", "lmr_relay_secret");
  let t = 1_000_000;
  const now = () => t;
  const requester = tab();
  const auth = createOwnerAuth({ fetch: server.fetch, storage: requester.session, local, url: URL_, anonKey: KEY, now,
    redirectUrl: (id) => callbackUrl(id, requester.loc) });
  return { server, local, requester, auth, now, advance: (ms) => { t += ms; } };
}

const capture = (tb, local, now) => captureVaultAuthCallback({ loc: tb.loc, history: tb.history, session: tb.session, local, now });

test("requesting a link: PKCE S256 challenge, no account creation, the verifier stays in this tab", async () => {
  const { server, local, requester, auth } = setup();
  await auth.requestLink(" owner@example.invalid ");
  const r = server.requests[0];
  const u = new URL(r.url);
  assert.equal(u.pathname, "/auth/v1/otp");
  const redirect = new URL(u.searchParams.get("redirect_to"));
  assert.equal(redirect.origin + redirect.pathname, SITE);
  const id = redirect.searchParams.get(CALLBACK_PARAM);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(r.body).sort(), ["code_challenge", "code_challenge_method", "create_user", "email"]);
  assert.equal(r.body.create_user, false);
  assert.equal(r.body.code_challenge_method, "s256");
  const pending = JSON.parse(requester.session.getItem(PENDING_KEY));
  assert.equal(pending.id, id);
  assert.match(pending.verifier, /^[A-Za-z0-9_-]{43}$/, "32 random bytes");
  assert.equal(r.body.code_challenge, b64url(createHash("sha256").update(pending.verifier).digest()));
  assert.ok(!r.url.includes(pending.verifier) && !JSON.stringify(r.body).includes(pending.verifier), "the verifier is never sent here");
  assert.deepEqual(Object.keys(JSON.parse(local.getItem(REQUEST_KEY))).sort(), ["expiresAt", "id"], "shared storage: the id only");
  assert.ok(![...local.raw.values()].some((v) => v.includes(pending.verifier)));
  assert.equal(local.getItem("lm_spotify_tokens"), "spotify-secret");
  assert.equal(auth.hasPendingLink(), true);
  assert.ok(!r.init.headers.Authorization.includes("spotify") && r.init.credentials === "omit" && r.init.cache === "no-store");
  await assert.rejects(auth.requestLink("not-an-email"), { code: "bad_email" });
});

test("the link opened in the same tab: the code is stripped from the address and exchanged once", async () => {
  const { server, local, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  requester.go(`${server.click()}#lde=shadow`);
  const cb = capture(requester, local, now);
  assert.equal(cb.own, true);
  assert.equal(requester.loc.href, `${SITE}#lde=shadow`, "auth parameters gone, the app's own fragment kept");
  assert.ok(requester.history.urls.every((u) => !/code=|lm_vault_auth/.test(u)));
  assert.equal(await auth.completeMagicLink(cb.code), "user-a");
  assert.equal(auth.isSignedIn(), true);
  assert.equal(requester.session.getItem(PENDING_KEY), null, "the verifier is deleted");
  assert.equal(local.getItem(REQUEST_KEY), null);
  assert.deepEqual(Object.keys(JSON.parse(requester.session.getItem(OWNER_SESSION_KEY))).sort(), ["refreshToken", "userId"]);
  await assert.rejects(auth.completeMagicLink(cb.code), { code: "no_request" }, "single use");
});

test("the link opened in a new tab (Android: a Chrome tab or Custom Tab): parked briefly, taken by the requesting tab", async () => {
  const { server, local, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const landing = tab(server.click());
  const cb = capture(landing, local, now);
  assert.deepEqual({ own: cb.own, parked: cb.parked }, { own: false, parked: true });
  assert.equal(cb.code, undefined, "the landing tab keeps no code");
  assert.equal(landing.loc.href, SITE);
  assert.equal(handoffWaiting(cb.id, { local, now }), true);
  // Another app tab without the request leaves it alone.
  assert.equal(takeHandoff({ session: tab().session, local, now }), null);
  assert.equal(handoffWaiting(cb.id, { local, now }), true);
  // The requesting tab comes back: it takes the code, deletes it, signs in.
  const results = [];
  auth.onLinkResult((r) => results.push(r));
  assert.equal(await auth.pollHandoff(), true);
  assert.deepEqual(results, [{ ok: true }]);
  assert.equal(auth.ownerId(), "user-a");
  assert.equal(local.getItem(HANDOFF_KEY), null);
  assert.equal(handoffWaiting(cb.id, { local, now }), false, "the landing tab can say: signed in in your other tab");
  assert.equal(landing.session.getItem(OWNER_SESSION_KEY), null, "no session in the landing tab");
});

test("a parked code expires; the landing tab is told; an expired request is refused", async () => {
  const { server, local, auth, now, advance } = setup();
  await auth.requestLink("owner@example.invalid");
  const cb = capture(tab(server.click()), local, now);
  advance(HANDOFF_TTL_MS + 1);
  assert.equal(handoffWaiting(cb.id, { local, now }), false);
  assert.equal(local.getItem(HANDOFF_KEY), null, "swept");
  assert.equal(await auth.pollHandoff(), false);
  advance(60 * 60_000);
  const t2 = tab(server.click());
  local.setItem(HANDOFF_KEY, JSON.stringify({ id: cb.id, code: "pkce-aaaaaaaaaaaa", expiresAt: now() - 1 }));
  sweepHandoff({ local, now });
  assert.equal(local.getItem(HANDOFF_KEY), null);
  // Exchange after the request's hour: refused locally.
  const own = tab(); own.session.setItem(PENDING_KEY, JSON.stringify({ id: cb.id, verifier: "v".repeat(43), expiresAt: now() - 1 }));
  const late = createOwnerAuth({ fetch: async () => assert.fail("no request"), storage: own.session, local, url: URL_, anonKey: KEY, now });
  await assert.rejects(late.completeMagicLink("pkce-bbbbbbbbbbbb"), { code: "link_expired" });
  assert.ok(t2);
});

test("crafted links cannot sign the owner in, or into another account (PKCE binds the code to this tab)", async () => {
  const { server, local, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const id = new URL(server.links[0].redirectTo).searchParams.get(CALLBACK_PARAM);
  // A link with the right id but the attacker's own code: the verifier does not match.
  requester.go(`${SITE}?${CALLBACK_PARAM}=${id}&code=${server.foreignCode()}`);
  const cb = capture(requester, local, now);
  assert.equal(cb.own, true);
  await assert.rejects(auth.completeMagicLink(cb.code), { code: "link_invalid" });
  assert.equal(auth.isSignedIn(), false);
  // A parked code for another request id is never taken.
  await auth.requestLink("owner@example.invalid");
  local.setItem(HANDOFF_KEY, JSON.stringify({ id: "f".repeat(32), code: server.foreignCode(), expiresAt: now() + 1000 }));
  assert.equal(await auth.pollHandoff(), false);
  assert.equal(auth.isSignedIn(), false);
  // A malformed id or code is rejected without storing anything.
  const t3 = tab(`${SITE}?${CALLBACK_PARAM}=../../x&code=pkce-cccccccccccc`);
  assert.deepEqual(capture(t3, local, now), { id: null, error: "no_request" });
  const t4 = tab(`${SITE}?${CALLBACK_PARAM}=${id}&code=<script>`);
  assert.equal(capture(t4, local, now).error, "link_invalid");
  assert.equal(t4.loc.search, "");
});

test("errors in the query or the fragment are stripped; only known codes, never the server's text", () => {
  const { local, now } = setup();
  const id = "a".repeat(32);
  const t1 = tab(`${SITE}?${CALLBACK_PARAM}=${id}&error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid`);
  assert.deepEqual(capture(t1, local, now), { id, error: "otp_expired" });
  assert.equal(t1.loc.href, SITE);
  const t2 = tab(`${SITE}?${CALLBACK_PARAM}=${id}#error=access_denied&error_code=otp_expired&error_description=Visit+evil.example`);
  assert.equal(capture(t2, local, now).error, "otp_expired");
  assert.equal(t2.loc.href, SITE);
  const t3 = tab(`${SITE}?${CALLBACK_PARAM}=${id}&error_code=${encodeURIComponent("<b>Call +1 555</b>")}`);
  assert.equal(capture(t3, local, now).error, "link_error");
  for (const text of Object.values(CALLBACK_TEXT)) assert.doesNotMatch(text, /evil|555/);
});

test("Spotify's login redirect is left to Spotify; other addresses are untouched", () => {
  const { local, now } = setup();
  for (const href of [`${SITE}?code=spotify-code&state=mirror`, `${SITE}?error=access_denied&state=mirror`, `${SITE}#gh=a/b/c`, `${SITE}?x=1#lde=lde`, SITE]) {
    const t = tab(href);
    assert.equal(capture(t, local, now), null, href);
    assert.equal(t.loc.href, href);
    assert.equal(t.history.urls.length, 0);
  }
});

test("an id-less redirect (Supabase fell back to the Site URL) still reaches the requesting tab", async () => {
  const { server, local, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const href = new URL(server.click());
  href.searchParams.delete(CALLBACK_PARAM);
  const landing = tab(href.href);
  const cb = capture(landing, local, now);
  assert.equal(cb.parked, true);
  assert.equal(landing.loc.href, SITE);
  assert.equal(await auth.pollHandoff(), true);
  assert.equal(auth.ownerId(), "user-a");
  assert.ok(requester);
});

test("tokens in the fragment (implicit flow) are removed and never used", () => {
  const { local, now } = setup();
  const t = tab(`${SITE}#access_token=secret-access&refresh_token=secret-refresh&expires_in=3600&token_type=bearer&type=magiclink&lde=shadow`);
  assert.deepEqual(capture(t, local, now), { id: null, error: "unsupported_flow" });
  assert.equal(t.loc.href, `${SITE}#lde=shadow`);
  assert.ok(![...local.raw.values()].some((v) => v.includes("secret-access") || v.includes("secret-refresh")));
  assert.ok(!t.session.getItem(OWNER_SESSION_KEY));
});

test("sign-out during the exchange: no session is stored", async () => {
  const server = fakeAuthServer();
  const local = memoryStorage();
  const requester = tab();
  let release;
  const held = new Promise((r) => { release = r; });
  const auth = createOwnerAuth({ fetch: async (u, i) => { if (u.includes("grant_type=pkce")) await held; return server.fetch(u, i); },
    storage: requester.session, local, url: URL_, anonKey: KEY, redirectUrl: (id) => callbackUrl(id, requester.loc) });
  await auth.requestLink("owner@example.invalid");
  requester.go(server.click());
  const cb = captureVaultAuthCallback({ loc: requester.loc, history: requester.history, session: requester.session, local });
  const p = auth.completeMagicLink(cb.code);
  await auth.signOut();
  release();
  await assert.rejects(p, { code: "superseded" });
  assert.equal(auth.isSignedIn(), false);
});

test("the requesting tab watches for the parked code (storage event, coming back to the foreground)", async () => {
  const { server, local, auth, now } = setup();
  const handlers = {};
  const win = { addEventListener: (k, f) => { handlers[k] = f; }, removeEventListener: (k) => { delete handlers[k]; },
    document: { visibilityState: "visible", addEventListener: (k, f) => { handlers[`doc:${k}`] = f; }, removeEventListener: () => {} } };
  const stop = auth.watchHandoff(win);
  assert.deepEqual(Object.keys(handlers).sort(), ["doc:visibilitychange", "focus", "pageshow", "storage"]);
  await auth.requestLink("owner@example.invalid");
  capture(tab(server.click()), local, now);
  const done = new Promise((r) => auth.onLinkResult(r));
  handlers.storage({ key: "something-else" });
  assert.equal(auth.isSignedIn(), false);
  handlers.storage({ key: HANDOFF_KEY });
  assert.deepEqual(await done, { ok: true });
  assert.equal(auth.ownerId(), "user-a");
  stop();
  assert.deepEqual(Object.keys(handlers).sort(), ["doc:visibilitychange"]);
});

test("a failed request leaves no verifier behind; a new request replaces the old one", async () => {
  const local = memoryStorage();
  const t = tab();
  const failing = createOwnerAuth({ fetch: async () => ({ ok: false, status: 429, json: async () => ({}) }), storage: t.session, local, url: URL_, anonKey: KEY,
    redirectUrl: (id) => callbackUrl(id, t.loc) });
  await assert.rejects(failing.requestLink("owner@example.invalid"), { code: "rate_limited" });
  assert.equal(t.session.getItem(PENDING_KEY), null);
  assert.equal(local.getItem(REQUEST_KEY), null);

  const { server, local: l2, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const old = server.click(0);
  await auth.requestLink("owner@example.invalid");
  requester.go(old);
  assert.deepEqual(capture(requester, l2, now).own, false, "the older link's id is no longer this tab's");
});

// ---------------------------------------------------------------------
// Hardening (after PR #102)
// ---------------------------------------------------------------------

test("signing out abandons a pending link request: no later sign-in from it, here or by handoff", async () => {
  const { server, local, requester, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const link = server.click();
  await auth.signOut();
  assert.equal(requester.session.getItem(PENDING_KEY), null, "verifier gone");
  assert.equal(local.getItem(REQUEST_KEY), null, "request id gone");
  assert.equal(auth.hasPendingLink(), false);
  // The link opened in another tab afterwards: parked, but this tab never takes it.
  const cb = capture(tab(link), local, now);
  assert.equal(cb.parked, true);
  assert.equal(await auth.pollHandoff(), false);
  assert.equal(auth.isSignedIn(), false);
  // ... nor in this tab.
  requester.go(link);
  const own = capture(requester, local, now);
  assert.equal(own.own, false, "no pending request in this tab any more");
  await assert.rejects(auth.completeMagicLink("pkce-dddddddddddd"), { code: "no_request" });
  assert.equal(auth.isSignedIn(), false);
  assert.ok(!server.requests.some((r) => r.url.includes("grant_type=pkce")), "never exchanged");
});

test("signing out drops a code already parked for this tab's request", async () => {
  const { server, local, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  capture(tab(server.click()), local, now);
  assert.ok(local.getItem(HANDOFF_KEY));
  await auth.signOut();
  assert.equal(local.getItem(HANDOFF_KEY), null);
});

test("signing out does not drop another request's parked code", async () => {
  const { local, auth, now } = setup();
  const other = JSON.stringify({ id: "e".repeat(32), code: "pkce-eeeeeeeeeeee", expiresAt: now() + 1000 });
  local.setItem(HANDOFF_KEY, other);
  await auth.signOut();
  assert.equal(local.getItem(HANDOFF_KEY), other);
});

test("the landing tab says 'signed in' only when the other tab reports success", async () => {
  const { server, local, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const cb = capture(tab(server.click()), local, now);
  const until = now() + HANDOFF_TTL_MS;
  assert.deepEqual(landingStatus(cb.id, until, { local, now }), { state: "waiting" });
  // Picked up but not finished yet: not success.
  const parked = local.getItem(HANDOFF_KEY);
  local.removeItem(HANDOFF_KEY);
  assert.deepEqual(landingStatus(cb.id, until, { local, now }), { state: "finishing" });
  local.setItem(HANDOFF_KEY, parked);
  assert.equal(await auth.pollHandoff(), true);
  assert.deepEqual(landingStatus(cb.id, until, { local, now }), { state: "ok" });
  assert.equal(local.getItem(RESULT_KEY), null, "read once");
});

test("a failed exchange in the other tab is reported as a failure, not success", async () => {
  const { server, local, auth, now } = setup();
  await auth.requestLink("owner@example.invalid");
  const id = new URL(server.links[0].redirectTo).searchParams.get(CALLBACK_PARAM);
  const cb = capture(tab(`${SITE}?${CALLBACK_PARAM}=${id}&code=${server.foreignCode()}`), local, now);
  assert.equal(cb.parked, true);
  const results = [];
  auth.onLinkResult((r) => results.push(r));
  assert.equal(await auth.pollHandoff(), true);
  assert.deepEqual(results, [{ ok: false, code: "link_invalid" }]);
  assert.equal(auth.isSignedIn(), false);
  assert.deepEqual(landingStatus(cb.id, now() + 1000, { local, now }), { state: "failed", code: "link_invalid" });
  assert.notEqual(CALLBACK_TEXT.link_invalid, CALLBACK_TEXT.taken);
});

test("a code picked up but never reported, or never picked up, ends as expired, not success", () => {
  const { local, now, advance } = setup();
  const id = "c".repeat(32);
  const until = now() + HANDOFF_TTL_MS;
  assert.deepEqual(landingStatus(id, until, { local, now }), { state: "finishing" });
  local.setItem(HANDOFF_KEY, JSON.stringify({ id, code: "pkce-ffffffffffff", expiresAt: until }));
  advance(HANDOFF_TTL_MS);
  assert.deepEqual(landingStatus(id, until, { local, now }), { state: "expired" });
  assert.equal(local.getItem(HANDOFF_KEY), null);
  // Another request's result is not ours.
  reportHandoffResult("d".repeat(32), true, null, { local, now });
  assert.deepEqual(landingStatus(id, now() + 1000, { local, now }), { state: "finishing" });
  // Results carry no secret and expire.
  assert.deepEqual(Object.keys(JSON.parse(local.getItem(RESULT_KEY))).sort(), ["code", "expiresAt", "id", "ok"]);
  advance(HANDOFF_TTL_MS + 1);
  sweepHandoff({ local, now });
  assert.equal(local.getItem(RESULT_KEY), null);
  reportHandoffResult("d".repeat(32), false, "<script>", { local, now });
  assert.equal(JSON.parse(local.getItem(RESULT_KEY)).code, "link_error");
});

test("sign-out cancels a Magic Link request still preparing its challenge", async () => {
  const { server, requester, local } = setup();
  let finishDigest;
  const auth = createOwnerAuth({
    fetch: server.fetch, storage: requester.session, local, url: URL_, anonKey: KEY,
    crypto: {
      getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes),
      subtle: { digest: () => new Promise((resolve) => { finishDigest = resolve; }) },
    },
  });

  const request = auth.requestLink("owner@example.invalid");
  await auth.signOut();
  finishDigest(new Uint8Array(32));
  await assert.rejects(request, { code: "superseded" });
  assert.equal(local.getItem(REQUEST_KEY), null);
  assert.equal(requester.session.getItem(PENDING_KEY), null);
  assert.equal(server.requests.length, 0);
});

test("a Magic Link is not sent when the requesting tab cannot store its verifier", async () => {
  const { server, local } = setup();
  const auth = createOwnerAuth({ fetch: server.fetch, storage: null, local, url: URL_, anonKey: KEY });
  await assert.rejects(auth.requestLink("owner@example.invalid"), { code: "storage" });
  assert.equal(local.getItem(REQUEST_KEY), null);
  assert.equal(server.requests.length, 0);
});

function pwaSetup() {
  const server = fakeAuthServer();
  const local = memoryStorage();
  let time = 1_000_000;
  const now = () => time;
  let queue = Promise.resolve();
  const locks = {
    request(_name, run) {
      const result = queue.then(run);
      queue = result.catch(() => {});
      return result;
    },
  };
  const durable = new Map();
  const credentials = {
    read: async (key) => structuredClone(durable.get(key)),
    write: async (key, value) => { durable.set(key, structuredClone(value)); },
    remove: async (key) => { durable.delete(key); },
  };
  const context = (opts = {}) => createOwnerAuth({
    fetch: server.fetch, storage: memoryStorage(), local, credentials, locks, standalone: true,
    url: URL_, anonKey: KEY, now, redirectUrl: (id) => callbackUrl(id, new URL(SITE)), ...opts,
  });
  const click = (href = server.click()) => capture(tab(href), local, now);
  return { server, local, durable, locks, context, click, now, advance: (ms) => { time += ms; } };
}

const owner = "owner@example.invalid";
const tokenRequests = (server, grant) => server.requests.filter((r) => r.url.includes(`grant_type=${grant}`));

function gate() {
  let open;
  const waiting = new Promise((resolve) => { open = resolve; });
  return { waiting, open };
}

test("an email landing tab hands off to a restarted PWA; an unchecked Remember me keeps the session tab-scoped", async () => {
  const { server, context, click, local } = pwaSetup();
  const requestingStorage = memoryStorage();
  await context({ storage: requestingStorage }).requestLink(owner);
  assert.equal(requestingStorage.getItem(PENDING_KEY), null);
  assert.ok(local.getItem(STANDALONE_PENDING_KEY));
  const landing = click();
  assert.equal(landing.parked, true);
  assert.equal(await context({ standalone: false }).pollHandoff(), false);
  const restartedPwa = context();
  assert.equal(await restartedPwa.pollHandoff(), true);
  assert.equal(restartedPwa.ownerId(), "user-a");
  assert.equal(context().ownerId(), null, "a second cold start has no persistent session without consent");
  assert.equal(local.getItem(REMEMBERED_KEY), null);
  assert.equal(local.getItem(STANDALONE_PENDING_KEY), null);
  assert.equal(local.getItem(HANDOFF_KEY), null);
  assert.equal(tokenRequests(server, "pkce").length, 1);
});

test("two reopened PWAs claim one handoff, and Remember me restores with refresh-only storage", async () => {
  const { server, context, click, local, durable } = pwaSetup();
  await context().requestLink(owner, { remember: true });
  const href = server.click();
  const landing = click(href);
  const restarted = context();
  assert.deepEqual(await Promise.all([restarted.pollHandoff(), context().pollHandoff()]), [true, false]);
  assert.equal(landing.id, JSON.parse(local.getItem(RESULT_KEY)).id);
  assert.equal(JSON.parse(local.getItem(RESULT_KEY)).ok, true);
  const remembered = durable.get(REMEMBERED_KEY);
  assert.deepEqual(Object.keys(remembered).sort(), ["id", "refreshToken", "revision", "userId"]);
  assert.doesNotMatch(JSON.stringify(remembered), /access-|pkce-|owner@example/);
  assert.deepEqual(Object.keys(JSON.parse(local.getItem(REMEMBERED_KEY))).sort(), ["id", "revision", "userId"]);
  const coldStart = context();
  assert.equal(coldStart.ownerId(), "user-a");
  assert.match(await coldStart.getAccessToken(), /^access-user-a-/);
  assert.notEqual(durable.get(REMEMBERED_KEY).refreshToken, remembered.refreshToken);
  click(href);
  assert.equal(await coldStart.pollHandoff(), false, "a replay cannot re-exchange the code");
  assert.equal(tokenRequests(server, "pkce").length, 1);
});

test("foreground return consumes the email handoff after missing the storage event", async () => {
  const { context, click } = pwaSetup();
  const auth = context();
  const handlers = {};
  const window = {
    document: { visibilityState: "hidden", addEventListener: (key, fn) => { handlers[key] = fn; } },
    addEventListener: (key, fn) => { handlers[key] = fn; },
  };
  const initialPoll = auth.pollHandoff();
  auth.watchHandoff(window);
  await initialPoll;
  await auth.requestLink(owner);
  click();
  assert.equal(auth.isSignedIn(), false);
  const result = new Promise((resolve) => auth.onLinkResult(resolve));
  window.document.visibilityState = "visible";
  handlers.visibilitychange();
  assert.deepEqual(await result, { ok: true });
  assert.equal(auth.ownerId(), "user-a");
});

test("remembered refreshes serialize and each context uses the latest rotated credential", async () => {
  const { server, context, durable, advance } = pwaSetup();
  const first = context();
  await first.verifyCode(owner, "123456", { remember: true });
  const original = durable.get(REMEMBERED_KEY);
  const second = context({ standalone: false });
  const entered = gate(), release = gate();
  const stalled = context({ fetch: async (url, init) => {
    if (url.includes("grant_type=refresh_token")) { entered.open(); await release.waiting; }
    return server.fetch(url, init);
  } });
  const refreshPwa = stalled.getAccessToken();
  await entered.waiting;
  const refreshChrome = second.getAccessToken();
  release.open();
  const values = await Promise.all([refreshPwa, refreshChrome]);
  assert.equal(values.every((value) => value.startsWith("access-user-a-")), true);
  const rotations = tokenRequests(server, "refresh_token");
  assert.equal(rotations.length, 2);
  assert.equal(rotations[0].body.refresh_token, original.refreshToken);
  assert.notEqual(rotations[1].body.refresh_token, original.refreshToken);
  assert.equal(durable.get(REMEMBERED_KEY).id, original.id);
  advance(3600_000);
  assert.notEqual(await second.getAccessToken(), values[1], "an expired in-memory token is renewed");
});

test("offline refresh retains consent; a refused rotated credential clears it across contexts", async () => {
  const { server, context, local, durable } = pwaSetup();
  const first = context();
  await first.verifyCode(owner, "123456", { remember: true });
  const firstEpoch = first.epoch();
  const offline = context({ fetch: async () => { throw new Error("offline"); } });
  await assert.rejects(offline.getAccessToken(), { code: "network" });
  assert.ok(local.getItem(REMEMBERED_KEY));
  const saved = durable.get(REMEMBERED_KEY);
  // The issuer no longer knows the stored token after revocation or expiry.
  durable.set(REMEMBERED_KEY, { ...saved, refreshToken: "expired" });
  await assert.rejects(context({ fetch: server.fetch }).getAccessToken(), { code: "rejected" });
  assert.equal(local.getItem(REMEMBERED_KEY), null);
  assert.equal(first.ownerId(), null);
  assert.notEqual(first.epoch(), firstEpoch);
});

test("sign-out invalidates a refresh already rotating in another context before the lock is released", async () => {
  const { server, context, local } = pwaSetup();
  const first = context();
  await first.verifyCode(owner, "123456", { remember: true });
  const rotated = gate(), release = gate();
  const chrome = context({ standalone: false, fetch: async (url, init) => {
    if (!url.includes("grant_type=refresh_token")) return server.fetch(url, init);
    const reply = await server.fetch(url, init);
    rotated.open();
    await release.waiting;
    return reply;
  } });
  const refresh = chrome.getAccessToken();
  const rejected = assert.rejects(refresh, { code: "superseded" });
  await rotated.waiting;
  const logout = first.signOut();
  assert.ok(local.getItem(SIGNOUT_KEY));
  assert.equal(context().ownerId(), null);
  release.open();
  await Promise.all([rejected, logout]);
  assert.equal(local.getItem(REMEMBERED_KEY), null);
  assert.equal(chrome.ownerId(), null);
  assert.ok(server.requests.some((r) => r.url.endsWith("logout?scope=local")));
});

test("signing out after a cold start clears the remembered record and attempts revocation", async () => {
  const { server, context, local } = pwaSetup();
  await context().verifyCode(owner, "123456", { remember: true });
  await context().signOut();
  assert.equal(context().ownerId(), null);
  assert.equal(local.getItem(REMEMBERED_KEY), null);
  assert.equal(tokenRequests(server, "refresh_token").length, 1);
  assert.ok(server.requests.some((r) => r.url.endsWith("logout?scope=local")));
});

test("sign-out in Chrome invalidates a pending PWA link, even when the app is restarted", async () => {
  const { server, context, click, local } = pwaSetup();
  await context().requestLink(owner, { remember: true });
  const href = server.click();
  click(href);
  await context({ standalone: false }).signOut();
  assert.equal(local.getItem(STANDALONE_PENDING_KEY), null);
  assert.equal(local.getItem(HANDOFF_KEY), null);
  click(href);
  assert.equal(await context().pollHandoff(), false);
  assert.equal(tokenRequests(server, "pkce").length, 0);
});

test("expired standalone recovery state is dropped, and replacement requests remain bound to their own verifier", async () => {
  const { server, context, click, local, advance } = pwaSetup();
  await context().requestLink(owner, { remember: true });
  const old = server.click();
  await context().requestLink(owner);
  click(old);
  assert.equal(await context().pollHandoff(), false);
  advance(LINK_TTL_MS + 1);
  click();
  assert.equal(await context().pollHandoff(), false);
  assert.equal(local.getItem(STANDALONE_PENDING_KEY), null);
  assert.equal(local.getItem(REMEMBERED_KEY), null);
  assert.equal(tokenRequests(server, "pkce").length, 0);
});

test("Remember me requires shared storage and Web Locks, while tab-scoped authentication still works", async () => {
  const { server, context } = pwaSetup();
  const auth = context({ locks: null });
  assert.equal(auth.canRemember(), false);
  await assert.rejects(auth.requestLink(owner, { remember: true }), { code: "storage" });
  assert.equal(server.requests.length, 0);
  await auth.verifyCode(owner, "123456");
  assert.equal(auth.ownerId(), "user-a");
});
