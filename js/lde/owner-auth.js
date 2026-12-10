// owner-auth.js — LDE.6 owner session for the private Listening Vault.
//
// A Supabase Auth session for the vault's owner, used ONLY by the reviewed
// vault clients (owner-client.js, device-admin.js). Sign-in is Supabase's
// default Magic Link with PKCE (no email template or SMTP change needed):
//   1. requestLink(email): a fresh code verifier (32 random bytes) is kept in
//      THIS tab's sessionStorage with a random request id; only its SHA-256
//      challenge goes to the server, with a redirect back to this page
//      carrying the request id (auth-callback.js);
//   2. the email link returns with a one-time authorization code, which
//      auth-callback.js strips from the address and routes to this tab;
//   3. completeMagicLink(code): the code and the verifier are exchanged once
//      (grant_type=pkce); the verifier is deleted before the request. Without
//      this tab's verifier a code is worthless, so a leaked or crafted link
//      cannot sign anyone in (and cannot sign the owner into another account).
// The numeric one-time code (requestCode / verifyCode) remains as a fallback
// for an email template that shows {{ .Token }}.
//
// The session is isolated from every other credential in this app:
//   * not Spotify OAuth (lm_spotify_*), not the relay read secret
//     (lm_relay_read_secret), not the GitHub token, not any Companion
//     credential. It never reads, writes or sends any of them, and they never
//     reach the vault;
//   * the access token lives in memory only. The refresh token is kept in
//     sessionStorage (this tab, cleared when the tab closes) under one key,
//     so a reload in the same tab stays signed in and nothing outlives it;
//   * signing out revokes the session on the server (best effort), clears the
//     key and tells every subscriber (the client drops its in-memory cache).
//
// Concurrency. Every session has an epoch (`epoch()`): it changes when a
// session begins (a verified code, even for the same owner), ends (sign-out)
// or is rejected (a refused refresh). A refresh keeps the epoch. Every async
// auth response is checked against the epoch it started in BEFORE any side
// effect (storage, memory, events): a late verify or refresh from an earlier
// epoch is dropped and can never overwrite, clear or announce a newer
// session. The client uses the epoch to drop RPC responses that started in
// an earlier session, including an earlier session of the same owner.
//
// No account is ever created from here (create_user: false): an address that
// is not the existing owner gets no session.
//
// Requests go to the project's Auth API with the publishable key that already
// ships in relay-config.js (an address and a public key, not secrets).

import { RELAY_URL, RELAY_ANON_KEY } from "../relay-config.js";
import { PENDING_KEY, REQUEST_KEY, HANDOFF_KEY, callbackUrl, takeHandoff, dropHandoff, reportHandoffResult } from "./auth-callback.js";

export const OWNER_SESSION_KEY = "lm_lde_owner_session";
const REFRESH_MARGIN_MS = 60_000;
/** Supabase's default email link lifetime is one hour. */
export const LINK_TTL_MS = 60 * 60_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class OwnerAuthError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * Create an owner-session manager. Everything is injectable for tests.
 * @param {{ fetch?: typeof fetch, storage?: Storage, local?: Storage, url?: string, anonKey?: string, now?: () => number,
 *           crypto?: Crypto, redirectUrl?: (id: string) => string }} [opts]
 */
export function createOwnerAuth({
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  storage = safeSessionStorage(),
  local = safeLocalStorage(),
  url = RELAY_URL,
  anonKey = RELAY_ANON_KEY,
  now = () => Date.now(),
  crypto: cryptoImpl = globalThis.crypto,
  redirectUrl = (id) => callbackUrl(id),
} = {}) {
  let access = null;          // { token, expiresAt } in memory only
  let refreshing = null;      // in-flight refresh: { promise, gen }
  let generation = 0;         // the epoch: bumps when a session begins, ends or is rejected
  let linkAttempt = 0;        // bumps on each link request and sign-out
  const listeners = new Set();

  const readStored = () => {
    try {
      const v = JSON.parse(storage?.getItem(OWNER_SESSION_KEY) || "null");
      return v && typeof v.refreshToken === "string" && typeof v.userId === "string" ? v : null;
    } catch { return null; }
  };
  const writeStored = (v) => { try { storage?.setItem(OWNER_SESSION_KEY, JSON.stringify(v)); } catch { /* storage off: memory only */ } };
  const clearStored = () => { try { storage?.removeItem(OWNER_SESSION_KEY); } catch { /* ignore */ } };
  const readPending = () => {
    try {
      const v = JSON.parse(storage?.getItem(PENDING_KEY) || "null");
      return v && typeof v.id === "string" && typeof v.verifier === "string" ? v : null;
    } catch { return null; }
  };
  const clearPending = () => {
    const p = readPending();
    try { storage?.removeItem(PENDING_KEY); } catch { /* ignore */ }
    try { if (p && JSON.parse(local?.getItem(REQUEST_KEY) || "null")?.id === p.id) local.removeItem(REQUEST_KEY); } catch { /* ignore */ }
  };
  const linkListeners = new Set();
  const linkResult = (r) => { for (const fn of linkListeners) { try { fn(r); } catch { /* ignore */ } } };
  const emit = (userId) => { for (const fn of listeners) { try { fn(userId); } catch { /* a listener must not break auth */ } } };

  async function authRequest(path, body, bearer = anonKey) {
    let res;
    try {
      res = await fetchFn(`${url}/auth/v1/${path}`, {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      });
    } catch { throw new OwnerAuthError("network"); }
    if (!res.ok) throw new OwnerAuthError(res.status === 429 ? "rate_limited" : res.status === 401 || res.status === 403 ? "rejected" : `http_${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  const validSession = (session) => !!session?.access_token && !!session?.refresh_token && typeof session?.user?.id === "string";
  const store = (session) => {
    access = { token: session.access_token, expiresAt: now() + Math.max(0, Number(session.expires_in) || 0) * 1000 };
    writeStored({ userId: session.user.id, refreshToken: session.refresh_token });
  };

  /** Start a session from an auth response, epoch-checked (shared by the code and the link). */
  async function beginSession(request) {
    // A new attempt supersedes any sign-in or refresh still in flight. The
    // current session (if any) keeps working until this one succeeds.
    const gen = ++generation;
    refreshing = null;
    let session;
    try { session = await request(); }
    catch (err) { throw gen === generation ? err : new OwnerAuthError("superseded"); }
    // Checked before ANY side effect: a newer sign-in or a sign-out wins.
    if (gen !== generation) throw new OwnerAuthError("superseded");
    if (!validSession(session)) throw new OwnerAuthError("bad_session");
    // A new session always starts a new epoch, even for the same owner, so
    // responses requested under the previous session are discarded.
    const epoch = ++generation;
    store(session);
    if (epoch === generation) emit(session.user.id);
    return session.user.id;
  }

  const api = {
    /** The signed-in owner's user id, or null. Reads no token. */
    ownerId() { return readStored()?.userId || null; },
    isSignedIn() { return !!readStored(); },

    /** Fallback step 1: email a one-time code to the existing owner address. */
    async requestCode(email) {
      const e = String(email || "").trim();
      if (!EMAIL_RE.test(e)) throw new OwnerAuthError("bad_email");
      await authRequest("otp", { email: e, create_user: false });
    },

    /** Fallback step 2: exchange a numeric code for a session. Returns the owner's user id. */
    async verifyCode(email, code) {
      const e = String(email || "").trim(), t = String(code || "").replace(/\s+/g, "");
      if (!/^\d{6,10}$/.test(t)) throw new OwnerAuthError("bad_code");
      return beginSession(() => authRequest("verify", { type: "email", email: e, token: t }));
    },

    /**
     * Magic Link step 1: email a sign-in link to the existing owner address.
     * The PKCE verifier stays in this tab; a new request replaces an older one
     * (an older link then no longer works here).
     */
    async requestLink(email) {
      const e = String(email || "").trim();
      if (!EMAIL_RE.test(e)) throw new OwnerAuthError("bad_email");
      if (!cryptoImpl?.subtle || !cryptoImpl?.getRandomValues) throw new OwnerAuthError("unsupported");
      if (!storage) throw new OwnerAuthError("storage");
      const attempt = ++linkAttempt;
      const id = hex(cryptoImpl.getRandomValues(new Uint8Array(16)));
      const verifier = base64url(cryptoImpl.getRandomValues(new Uint8Array(32)));
      const challenge = base64url(new Uint8Array(await cryptoImpl.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      if (attempt !== linkAttempt) throw new OwnerAuthError("superseded");
      const expiresAt = now() + LINK_TTL_MS;
      try { storage.setItem(PENDING_KEY, JSON.stringify({ id, verifier, expiresAt })); } catch { throw new OwnerAuthError("storage"); }
      try { local?.setItem(REQUEST_KEY, JSON.stringify({ id, expiresAt })); } catch { /* only for an id-less redirect */ }
      try {
        await authRequest(`otp?redirect_to=${encodeURIComponent(redirectUrl(id))}`,
          { email: e, create_user: false, code_challenge: challenge, code_challenge_method: "s256" });
      } catch (err) { if (readPending()?.id === id) clearPending(); throw err; }
    },

    /** Is a Magic Link request from this tab still waiting for its link? */
    hasPendingLink() { const p = readPending(); return !!p && p.expiresAt > now(); },

    /**
     * Magic Link step 2: exchange the authorization code from the link, with
     * this tab's verifier, for a session. The verifier is used once.
     */
    async completeMagicLink(code) {
      const pending = readPending();
      clearPending();
      if (!pending) throw new OwnerAuthError("no_request");
      if (!(pending.expiresAt > now())) throw new OwnerAuthError("link_expired");
      try {
        return await beginSession(() => authRequest("token?grant_type=pkce", { auth_code: String(code || ""), code_verifier: pending.verifier }));
      } catch (err) {
        throw /^(rejected|http_4\d\d)$/.test(err.code) ? new OwnerAuthError("link_invalid") : err;
      }
    },

    /**
     * Take a code another tab parked for this tab's request (the email link
     * opened in a new tab) and finish signing in. Reports to onLinkResult.
     */
    async pollHandoff() {
      const pending = readPending();
      if (!pending) return false;
      const code = takeHandoff({ session: storage, local, now });
      if (!code) return false;
      // The landing tab waits for this report: it says "signed in" only on success.
      try {
        await api.completeMagicLink(code);
        reportHandoffResult(pending.id, true, null, { local, now });
        linkResult({ ok: true });
      } catch (err) {
        reportHandoffResult(pending.id, false, err.code || "link_error", { local, now });
        linkResult({ ok: false, code: err.code || "link_error" });
      }
      return true;
    },

    /** Watch for a parked code: on a storage change and when the tab comes back. Returns a stop function. */
    watchHandoff(win = globalThis.window) {
      if (!win?.addEventListener) return () => {};
      const poll = () => { void api.pollHandoff(); };
      const onStorage = (ev) => { if (!ev || ev.key === HANDOFF_KEY) poll(); };
      const onVisible = () => { if (win.document?.visibilityState !== "hidden") poll(); };
      win.addEventListener("storage", onStorage);
      win.addEventListener("focus", poll);
      win.addEventListener("pageshow", poll);
      win.document?.addEventListener?.("visibilitychange", onVisible);
      poll();
      return () => {
        win.removeEventListener("storage", onStorage);
        win.removeEventListener("focus", poll);
        win.removeEventListener("pageshow", poll);
        win.document?.removeEventListener?.("visibilitychange", onVisible);
      };
    },

    /** Subscribe to Magic Link outcomes finished in the background ({ ok } or { ok: false, code }). */
    onLinkResult(fn) { linkListeners.add(fn); return () => linkListeners.delete(fn); },

    /** A valid access token for the vault, refreshed when within a minute of expiry; null when signed out. */
    async getAccessToken() {
      if (access && access.expiresAt - now() > REFRESH_MARGIN_MS) return access.token;
      const stored = readStored();
      if (!stored) { access = null; return null; }
      const gen = generation;
      if (!refreshing || refreshing.gen !== gen) {
        const entry = { gen, promise: null };
        entry.promise = (async () => {
          try {
            const session = await authRequest("token?grant_type=refresh_token", { refresh_token: stored.refreshToken });
            // Only for the same epoch and the same stored session: a late
            // refresh never overwrites a newer sign-in or revives a sign-out.
            if (gen !== generation || readStored()?.refreshToken !== stored.refreshToken) return;
            if (!validSession(session) || session.user.id !== stored.userId) throw new OwnerAuthError("bad_session");
            store(session);
          } catch (err) {
            const current = gen === generation && readStored()?.refreshToken === stored.refreshToken;
            if (current && err.code === "rejected") { generation++; access = null; clearStored(); emit(null); }
            if (current) throw err;   // this session's own failure; a stale one is dropped
          } finally { if (refreshing === entry) refreshing = null; }
        })();
        refreshing = entry;
      }
      await refreshing.promise;
      // A token is handed out only for the epoch the caller started in.
      if (gen !== generation) throw new OwnerAuthError("superseded");
      return access?.token || null;
    },

    /** The session epoch: changes when a session begins, ends or is rejected (not on refresh). */
    epoch() { return generation; },

    /** Sign out: revoke on the server (best effort), forget everything locally, notify. */
    async signOut() {
      const token = access?.token;
      linkAttempt++;
      generation++;
      access = null; refreshing = null;
      const had = !!readStored();
      clearStored();
      // A sign-in link requested before signing out must not sign this tab
      // in afterwards: forget the verifier, the request and any parked code.
      const pending = readPending();
      clearPending();
      if (pending) dropHandoff(pending.id, { local });
      if (had || token) emit(null);
      if (token) { try { await authRequest("logout?scope=local", {}, token); } catch { /* already forgotten locally */ } }
    },

    /** Subscribe to owner changes (user id, or null on sign-out). Returns an unsubscribe function. */
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return api;
}

function safeSessionStorage() {
  try { return globalThis.sessionStorage || null; } catch { return null; }
}
function safeLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let shared = null;
/** The app's single owner session. In a browser it watches for a Magic Link finished in another tab. */
export function ownerAuth() {
  if (!shared) { shared = createOwnerAuth(); shared.watchHandoff(); }
  return shared;
}
