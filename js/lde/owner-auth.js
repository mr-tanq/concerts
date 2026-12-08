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
  let refreshing = null;      // in-flight refresh promise
  let generation = 0;         // bumps on sign-out / sign-in so late responses are dropped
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

  function accept(session, gen) {
    if (gen !== generation) return null; // signed out (or in as someone else) meanwhile
    const userId = session?.user?.id;
    if (!session?.access_token || !session?.refresh_token || typeof userId !== "string") throw new OwnerAuthError("bad_session");
    const before = readStored()?.userId || null;
    access = { token: session.access_token, expiresAt: now() + Math.max(0, Number(session.expires_in) || 0) * 1000 };
    writeStored({ userId, refreshToken: session.refresh_token });
    if (before !== userId) emit(userId);
    return userId;
  }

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
      const previous = readStored()?.userId || null;
      const gen = ++generation;      // drop any refresh still in flight for an earlier session
      access = null; refreshing = null;
      const session = await authRequest("verify", { type: "email", email: e, token: t });
      if (previous && session?.user?.id !== previous) { clearStored(); emit(null); }
      return accept(session, gen);
    },

    /** A valid access token for the vault, refreshed when within a minute of expiry; null when signed out. */
    async getAccessToken() {
      if (access && access.expiresAt - now() > REFRESH_MARGIN_MS) return access.token;
      const stored = readStored();
      if (!stored) { access = null; return null; }
      if (!refreshing) {
        const gen = generation;
        refreshing = (async () => {
          try {
            const session = await authRequest("token?grant_type=refresh_token", { refresh_token: stored.refreshToken });
            accept(session, gen);
          } catch (err) {
            if (gen === generation && err.code === "rejected") { access = null; clearStored(); emit(null); }
            throw err;
          } finally { refreshing = null; }
        })();
      }
      await refreshing;
      return access?.token || null;
    },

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
