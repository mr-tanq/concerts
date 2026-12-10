// owner-auth.js — LDE.6 owner session for the private Listening Vault.
//
// A Supabase Auth session for the vault's owner, used ONLY by the reviewed
// vault clients (owner-client.js, device-admin.js). Sign-in is Supabase's
// default Magic Link with PKCE (no email template or SMTP change needed):
//   1. requestLink(email): a fresh code verifier (32 random bytes) is kept in
//      tab storage, or short-lived browser storage for an installed PWA. Its SHA-256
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
//     sessionStorage by default. Remember me moves the refresh credential to
//     browser storage, with rotation serialized by an origin-wide lock;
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

import { ownerCredentialStore, createOwnerBrowserState, REMEMBERED_KEY, SIGNOUT_KEY, STANDALONE_PENDING_KEY } from "./owner-browser-state.js";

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
 *           crypto?: Crypto, locks?: LockManager, standalone?: boolean, redirectUrl?: (id: string) => string }} [opts]
 */
export function createOwnerAuth({
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  storage = safeSessionStorage(),
  local = safeLocalStorage(),
  url = RELAY_URL,
  anonKey = RELAY_ANON_KEY,
  now = () => Date.now(),
  crypto: cryptoImpl = globalThis.crypto,
  locks = globalThis.navigator?.locks,
  credentials = ownerCredentialStore(),
  standalone = globalThis.matchMedia?.("(display-mode: standalone)")?.matches === true,
  redirectUrl = (id) => callbackUrl(id),
} = {}) {
  const browser = createOwnerBrowserState(local, credentials, locks, cryptoImpl, now);
  const recoverInPwa = standalone && browser.available;
  let access = null;          // { token, expiresAt } in memory only
  let refreshing = null;      // in-flight refresh: { promise, gen }
  let generation = 0;         // the epoch: bumps when a session begins, ends or is rejected
  let linkAttempt = 0;        // bumps on each link request and sign-out
  const listeners = new Set();

  const readStored = () => {
    try {
      const v = JSON.parse(storage?.getItem(OWNER_SESSION_KEY) || "null");
      if (v && typeof v.refreshToken === "string" && typeof v.userId === "string"
          && (v.revision ?? null) === browser.revision()) return v;
    } catch { /* browser storage may still be accessible */ }
    return browser.remembered();
  };
  const writeStored = (v) => { try { storage?.setItem(OWNER_SESSION_KEY, JSON.stringify(v)); } catch { /* storage off: memory only */ } };
  const clearStored = () => { try { storage?.removeItem(OWNER_SESSION_KEY); } catch { /* ignore */ } };
  const readPending = () => {
    try {
      const v = JSON.parse(storage?.getItem(PENDING_KEY) || "null");
      return v && typeof v.id === "string" && typeof v.verifier === "string"
        && (v.revision ?? null) === browser.revision() ? v : null;
    } catch { return null; }
  };
  const clearRequest = (id) => {
    try { if (id && JSON.parse(local?.getItem(REQUEST_KEY) || "null")?.id === id) local.removeItem(REQUEST_KEY); } catch { /* ignore */ }
  };
  const clearPending = () => {
    clearRequest(readPending()?.id);
    try { storage?.removeItem(PENDING_KEY); } catch { /* ignore */ }
  };
  const linkListeners = new Set();
  const linkResult = (r) => { for (const fn of linkListeners) { try { fn(r); } catch { /* ignore */ } } };
  const emit = (userId) => { for (const fn of listeners) { try { fn(userId); } catch { /* a listener must not break auth */ } } };

  const identity = (stored) => stored?.id || stored?.userId || null;
  let observed = identity(readStored());
  const syncSession = () => {
    const stored = readStored();
    const id = identity(stored);
    if (id !== observed) {
      observed = id;
      generation++;
      access = null;
      refreshing = null;
      emit(stored?.userId ?? null);
    }
    return stored;
  };

  async function authRequest(path, body, bearer = anonKey) {
    let res;
    try {
      res = await fetchFn(`${url}/auth/v1/${path}`, {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      });
    } catch { throw new OwnerAuthError("network"); }
    if (!res.ok) {
      if (path === "token?grant_type=refresh_token" && res.status === 400) {
        const body = await res.json().catch(() => null);
        if (["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired"].includes(body?.error_code)) {
          throw new OwnerAuthError("rejected");
        }
      }
      throw new OwnerAuthError(res.status === 429 ? "rate_limited" : res.status === 401 || res.status === 403 ? "rejected" : `http_${res.status}`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  const validSession = (session) => !!session?.access_token && !!session?.refresh_token && typeof session?.user?.id === "string";
  const store = async (session, { id, revision }, current) => {
    const record = { userId: session.user.id, refreshToken: session.refresh_token };
    if (revision !== null) record.revision = revision;
    if (id) {
      try { await browser.remember({ ...record, id, revision }); }
      catch { throw new OwnerAuthError("storage"); }
      if (!current()) throw new OwnerAuthError("superseded");
      clearStored();
    } else writeStored(record);
    access = { token: session.access_token, expiresAt: now() + Math.max(0, Number(session.expires_in) || 0) * 1000 };
    observed = identity(id ? { id } : record);
  };

  /** Start a new session. Persistent callers hold the browser lock. */
  async function beginSession(request, { remember = false, revision = browser.revision() } = {}) {
    syncSession();
    const gen = ++generation;
    refreshing = null;
    const current = () => gen === generation && revision === browser.revision();
    if (!current()) throw new OwnerAuthError("superseded");
    let session;
    try { session = await request(); }
    catch (err) { throw current() ? err : new OwnerAuthError("superseded"); }
    if (!current()) throw new OwnerAuthError("superseded");
    if (!validSession(session)) throw new OwnerAuthError("bad_session");
    await store(session, { id: remember ? browser.newId() : null, revision }, current);
    if (!current()) throw new OwnerAuthError("superseded");
    generation++;
    emit(session.user.id);
    return session.user.id;
  }

  async function exchangeLink(code, pending) {
    if (!pending) throw new OwnerAuthError("no_request");
    if (!(pending.expiresAt > now())) throw new OwnerAuthError("link_expired");
    try {
      return await beginSession(() => authRequest("token?grant_type=pkce", {
        auth_code: String(code || ""), code_verifier: pending.verifier,
      }), { remember: pending.remember, revision: pending.revision ?? null });
    } catch (err) {
      throw /^(rejected|http_4\d\d)$/.test(err.code) ? new OwnerAuthError("link_invalid") : err;
    }
  }

  async function finishHandoff(pending, exchange) {
    try {
      await exchange();
      if ((pending.revision ?? null) !== browser.revision()) throw new OwnerAuthError("superseded");
      reportHandoffResult(pending.id, true, null, { local, now });
      linkResult({ ok: true });
    } catch (err) {
      reportHandoffResult(pending.id, false, err.code || "link_error", { local, now });
      linkResult({ ok: false, code: err.code || "link_error" });
    }
    return true;
  }

  const api = {
    /** The signed-in owner's user id, or null. Reads no token. */
    ownerId() { return syncSession()?.userId || null; },
    isSignedIn() { return !!api.ownerId(); },
    canRemember() { return browser.available; },

    /** Fallback step 1: email a one-time code to the existing owner address. */
    async requestCode(email) {
      const e = String(email || "").trim();
      if (!EMAIL_RE.test(e)) throw new OwnerAuthError("bad_email");
      await authRequest("otp", { email: e, create_user: false });
    },

    /** Fallback step 2: exchange a numeric code for a session. Returns the owner's user id. */
    async verifyCode(email, code, { remember = false } = {}) {
      const e = String(email || "").trim(), t = String(code || "").replace(/\s+/g, "");
      if (!/^\d{6,10}$/.test(t)) throw new OwnerAuthError("bad_code");
      if (remember && !browser.available) throw new OwnerAuthError("storage");
      const revision = browser.revision();
      const verify = () => beginSession(() => authRequest("verify", { type: "email", email: e, token: t }), { remember, revision });
      return remember ? browser.lock(verify) : verify();
    },

    /**
     * Magic Link step 1: email a sign-in link to the existing owner address.
     * The PKCE verifier stays in this tab; a new request replaces an older one
     * (an older link then no longer works here).
     */
    async requestLink(email, { remember = false } = {}) {
      const e = String(email || "").trim();
      if (!EMAIL_RE.test(e)) throw new OwnerAuthError("bad_email");
      if (!cryptoImpl?.subtle || !cryptoImpl?.getRandomValues) throw new OwnerAuthError("unsupported");
      if ((!storage && !(recoverInPwa && remember)) || (remember && !browser.available)) throw new OwnerAuthError("storage");
      const attempt = ++linkAttempt;
      const revision = browser.revision();
      const id = hex(cryptoImpl.getRandomValues(new Uint8Array(16)));
      const verifier = base64url(cryptoImpl.getRandomValues(new Uint8Array(32)));
      const challenge = base64url(new Uint8Array(await cryptoImpl.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      const expiresAt = now() + LINK_TTL_MS;
      const pending = { id, verifier, expiresAt };
      if (remember) pending.remember = true;
      if (revision !== null) pending.revision = revision;
      const prepare = async () => {
        if (attempt !== linkAttempt || revision !== browser.revision()) throw new OwnerAuthError("superseded");
        try {
          if (recoverInPwa) await browser.savePending({ ...pending, revision });
          else storage.setItem(PENDING_KEY, JSON.stringify(pending));
        } catch { throw new OwnerAuthError("storage"); }
        if (attempt !== linkAttempt || revision !== browser.revision()) throw new OwnerAuthError("superseded");
        try { local?.setItem(REQUEST_KEY, JSON.stringify({ id, expiresAt })); } catch { /* only for an id-less redirect */ }
      };
      if (recoverInPwa) await browser.lock(prepare);
      else await prepare();
      try {
        await authRequest(`otp?redirect_to=${encodeURIComponent(redirectUrl(id))}`,
          { email: e, create_user: false, code_challenge: challenge, code_challenge_method: "s256" });
      } catch (err) {
        if (recoverInPwa) await browser.lock(async () => {
          if ((await browser.pending())?.id === id) { await browser.clearPending(); clearRequest(id); }
        });
        else if (readPending()?.id === id) clearPending();
        throw err;
      }
    },

    /** Is this context waiting for its email link? */
    hasPendingLink() {
      if (recoverInPwa && browser.hasPending()) return true;
      const pending = readPending();
      return !!pending && pending.expiresAt > now();
    },

    /** Complete a callback whose verifier was kept in this tab. */
    async completeMagicLink(code) {
      const pending = readPending();
      clearPending();
      const exchange = () => exchangeLink(code, pending);
      return pending?.remember ? browser.lock(exchange) : exchange();
    },

    /** A reopened standalone app can consume its one-time handoff under the origin lock. */
    async pollHandoff() {
      if (recoverInPwa) {
        const recovered = await browser.lock(async () => {
          await browser.clearInvalidated();
          await browser.sweepPending();
          const pending = await browser.pending();
          if (!pending) return false;
          const code = takeHandoff({ pendingId: pending.id, local, now });
          if (!code) return false;
          await browser.clearPending();
          clearRequest(pending.id);
          return finishHandoff(pending, () => exchangeLink(code, pending));
        });
        if (recovered) return true;
      }
      const pending = readPending();
      if (!pending) return false;
      const code = takeHandoff({ session: storage, local, now });
      if (!code) return false;
      return finishHandoff(pending, () => api.completeMagicLink(code));
    },

    /** Watch for a parked code: on a storage change and when the tab comes back. Returns a stop function. */
    watchHandoff(win = globalThis.window) {
      if (!win?.addEventListener) return () => {};
      const poll = () => { syncSession(); void api.pollHandoff().catch(() => {}); };
      const onStorage = (ev) => {
        if (!ev?.key || ev.key === HANDOFF_KEY) poll();
        else if (ev.key === REMEMBERED_KEY || ev.key === SIGNOUT_KEY) syncSession();
      };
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
      const stored = syncSession();
      if (access && access.expiresAt - now() > REFRESH_MARGIN_MS) return access.token;
      if (!stored) { access = null; return null; }
      const gen = generation;
      if (!refreshing || refreshing.gen !== gen) {
        const entry = { gen, promise: null };
        const refresh = async () => {
          // Read the latest rotated credential after acquiring the browser lock.
          const latest = stored.id ? await browser.readRemembered() : syncSession();
          if (gen !== generation || !latest || identity(latest) !== identity(stored)) return;
          const revision = browser.revision();
          const current = () => gen === generation && revision === browser.revision()
            && (latest.id ? readStored()?.id === latest.id : readStored()?.refreshToken === latest.refreshToken);
          try {
            const session = await authRequest("token?grant_type=refresh_token", { refresh_token: latest.refreshToken });
            if (!current()) return;
            if (!validSession(session) || session.user.id !== latest.userId) throw new OwnerAuthError("bad_session");
            await store(session, { id: latest.id, revision }, current);
          } catch (err) {
            if (!current()) return;
            if (err.code === "rejected") {
              if (latest.id) await browser.forget();
              else clearStored();
              syncSession();
            }
            throw err;
          }
        };
        entry.promise = (stored.id ? browser.lock(refresh) : refresh())
          .finally(() => { if (refreshing === entry) refreshing = null; });
        refreshing = entry;
      }
      await refreshing.promise;
      syncSession();
      // A token is handed out only for the epoch the caller started in.
      if (gen !== generation) throw new OwnerAuthError("superseded");
      return access?.token || null;
    },

    /** The session epoch: changes when a session begins, ends or is rejected (not on refresh). */
    epoch() { syncSession(); return generation; },

    /** Sign out: revoke on the server (best effort), forget everything locally, notify. */
    async signOut() {
      const stored = syncSession();
      let token = access?.token;
      const pending = readPending();
      const revision = browser.revision();
      linkAttempt++;
      generation++;
      access = null;
      refreshing = null;
      observed = null;
      clearPending();
      clearStored();
      // Publish invalidation before any await. The lock protects cleanup from
      // a concurrent new sign-in, and old responses check the revision.
      try { browser.invalidate(); } catch { /* still clear the credential below */ }
      if (pending) dropHandoff(pending.id, { local });
      if (stored || token) emit(null);
      let forgotten;
      try {
        if (browser.available) {
          forgotten = await browser.lock(() => browser.signOut(revision, { force: revision === browser.revision() }));
        }
      } catch { /* the sign-out revision keeps the old records invalid */ }
      if (forgotten?.pending) {
        clearRequest(forgotten.pending.id);
        dropHandoff(forgotten.pending.id, { local });
      }
      try {
        // A cold-started app may have only the refresh credential. Use it
        // solely to revoke the old server session, without storing the reply.
        if (!token && forgotten?.remembered) {
          const session = await authRequest("token?grant_type=refresh_token", { refresh_token: forgotten.remembered.refreshToken });
          if (session?.user?.id === forgotten.remembered.userId) token = session.access_token;
        }
        if (token) await authRequest("logout?scope=local", {}, token);
      } catch { /* already forgotten locally */ }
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
