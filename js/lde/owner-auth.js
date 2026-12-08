// owner-auth.js — LDE.6 owner session for the private Listening Vault.
//
// A Supabase Auth session for the vault's owner (decision D2: email one-time
// code), used ONLY by js/lde/owner-client.js. It is isolated from every other
// credential in this app:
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

export const OWNER_SESSION_KEY = "lm_lde_owner_session";
const REFRESH_MARGIN_MS = 60_000;

export class OwnerAuthError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * Create an owner-session manager. Everything is injectable for tests.
 * @param {{ fetch?: typeof fetch, storage?: Storage, url?: string, anonKey?: string, now?: () => number }} [opts]
 */
export function createOwnerAuth({
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  storage = safeSessionStorage(),
  url = RELAY_URL,
  anonKey = RELAY_ANON_KEY,
  now = () => Date.now(),
} = {}) {
  let access = null;          // { token, expiresAt } in memory only
  let refreshing = null;      // in-flight refresh: { promise, gen }
  let generation = 0;         // the epoch: bumps when a session begins, ends or is rejected
  const listeners = new Set();

  const readStored = () => {
    try {
      const v = JSON.parse(storage?.getItem(OWNER_SESSION_KEY) || "null");
      return v && typeof v.refreshToken === "string" && typeof v.userId === "string" ? v : null;
    } catch { return null; }
  };
  const writeStored = (v) => { try { storage?.setItem(OWNER_SESSION_KEY, JSON.stringify(v)); } catch { /* storage off: memory only */ } };
  const clearStored = () => { try { storage?.removeItem(OWNER_SESSION_KEY); } catch { /* ignore */ } };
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

  const api = {
    /** The signed-in owner's user id, or null. Reads no token. */
    ownerId() { return readStored()?.userId || null; },
    isSignedIn() { return !!readStored(); },

    /** Step 1: email a one-time code to the existing owner address. */
    async requestCode(email) {
      const e = String(email || "").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new OwnerAuthError("bad_email");
      await authRequest("otp", { email: e, create_user: false });
    },

    /** Step 2: exchange the code for a session. Returns the owner's user id. */
    async verifyCode(email, code) {
      const e = String(email || "").trim(), t = String(code || "").replace(/\s+/g, "");
      if (!/^\d{6,10}$/.test(t)) throw new OwnerAuthError("bad_code");
      // A new attempt supersedes any verify or refresh still in flight. The
      // current session (if any) keeps working until this one succeeds.
      const gen = ++generation;
      refreshing = null;
      let session;
      try { session = await authRequest("verify", { type: "email", email: e, token: t }); }
      catch (err) { throw gen === generation ? err : new OwnerAuthError("superseded"); }
      // Checked before ANY side effect: a newer verify or a sign-out wins.
      if (gen !== generation) throw new OwnerAuthError("superseded");
      if (!validSession(session)) throw new OwnerAuthError("bad_session");
      // A new session always starts a new epoch, even for the same owner, so
      // responses requested under the previous session are discarded.
      const epoch = ++generation;
      store(session);
      if (epoch === generation) emit(session.user.id);
      return session.user.id;
    },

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
      generation++;
      access = null; refreshing = null;
      const had = !!readStored();
      clearStored();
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

let shared = null;
/** The app's single owner session. */
export function ownerAuth() {
  if (!shared) shared = createOwnerAuth();
  return shared;
}
