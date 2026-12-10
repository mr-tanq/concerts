// auth-callback.js — the Listening Vault's Magic Link landing (PKCE).
//
// Supabase's default Magic Link email links to the project's Auth server,
// which redirects back here with a one-time authorization code:
//   https://…/concerts/?lm_vault_auth=<request id>&code=<auth code>
// (or with error=…&error_code=… in the query or the fragment).
//
// This module is loaded statically by app.js and runs FIRST, before the
// Spotify login handler (which also reads ?code=) and before any vault code.
// It makes no request and needs no credential. It:
//   * removes every auth parameter from the address at once
//     (history.replaceState): the code, the error, the request id, and any
//     token a misconfigured flow might put in the fragment. Nothing auth-related
//     stays in the URL, the history entry, a bookmark or a reload;
//   * never logs anything and never renders the server's error_description
//     (a crafted link could put any text there): only known error codes;
//   * routes the code to the tab that asked for the link. A link opened from
//     an email app lands in a NEW tab (on Android usually a Chrome tab or a
//     Custom Tab), but the PKCE verifier lives only in the requesting tab's
//     sessionStorage. So, unless this tab is the requester, the code is
//     parked in localStorage for at most HANDOFF_TTL_MS under one key, bound
//     to the request id; the requesting tab takes it (storage event, or when
//     it comes back to the foreground), deletes it and exchanges it. The code
//     is useless without that tab's verifier, single use, and expires on the
//     server within minutes.
//
// Spotify's login always returns state=mirror. A code without state is never
// Spotify's, so it is treated as a vault callback even if Supabase dropped the
// request id (a redirect to the bare Site URL).

export const CALLBACK_PARAM = "lm_vault_auth";
/** sessionStorage (requesting tab only): { id, verifier, expiresAt }. */
export const PENDING_KEY = "lm_lde_owner_pkce";
/** localStorage: { id, expiresAt } of the latest request, no secret (to recognise an id-less redirect). */
export const REQUEST_KEY = "lm_lde_owner_link_request";
/** localStorage, briefly: { id, code, expiresAt } for the requesting tab. */
export const HANDOFF_KEY = "lm_lde_owner_handoff";
export const HANDOFF_TTL_MS = 5 * 60_000;
/**
 * localStorage, briefly: { id, ok, code, expiresAt }, written by the
 * requesting tab after it tried the parked code, so the landing tab reports
 * what actually happened (not merely that the code was picked up). No secret.
 */
export const RESULT_KEY = "lm_lde_owner_handoff_result";

const QUERY_KEYS = [CALLBACK_PARAM, "code", "error", "error_code", "error_description"];
const FRAGMENT_KEYS = [...QUERY_KEYS, "access_token", "refresh_token", "provider_token", "provider_refresh_token",
  "expires_in", "expires_at", "token_type", "type", "sb"];
const TOKEN_KEYS = ["access_token", "refresh_token", "provider_token", "provider_refresh_token"];
const ID_RE = /^[0-9a-f]{32}$/;
const CODE_RE = /^[A-Za-z0-9._~-]{8,512}$/;
const ERROR_RE = /^[a-z_]{1,64}$/;

const read = (storage, key) => {
  try { const v = JSON.parse(storage?.getItem(key) || "null"); return v && typeof v === "object" ? v : null; } catch { return null; }
};
const write = (storage, key, value) => { try { storage?.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };
const remove = (storage, key) => { try { storage?.removeItem(key); } catch { /* ignore */ } };

/**
 * Capture and strip a vault auth callback. Returns null when the address
 * carries none, otherwise:
 *   { id, own: true,  code }   this tab asked for the link: exchange `code` here
 *   { id, own: false, parked } another tab asked: the code was parked for it
 *   { id, error }              the link failed (a known code, e.g. "otp_expired")
 */
export function captureVaultAuthCallback({
  loc = globalThis.location,
  history = globalThis.history,
  session = safe("sessionStorage"),
  local = safe("localStorage"),
  now = () => Date.now(),
} = {}) {
  if (!loc) return null;
  const query = new URLSearchParams(loc.search || "");
  const fragment = new URLSearchParams((loc.hash || "").slice(1));
  const fromQuery = query.has(CALLBACK_PARAM);
  // Spotify always sends state; a code without one is the vault's.
  const idless = !fromQuery && !query.has("state") && (query.has("code") || query.has("error_code") || fragment.has("error_code"));
  const tokensInFragment = TOKEN_KEYS.some((k) => fragment.has(k));
  if (!fromQuery && !idless && !tokensInFragment) return null;

  const pick = (k) => query.get(k) || fragment.get(k) || null;
  const request = read(local, REQUEST_KEY);
  const rawId = fromQuery ? query.get(CALLBACK_PARAM) : request?.expiresAt > now() ? request.id : null;
  const code = query.get("code");
  const rawError = pick("error_code") || pick("error");

  // Strip first, before anything else can read or store the address.
  for (const k of QUERY_KEYS) query.delete(k);
  for (const k of FRAGMENT_KEYS) fragment.delete(k);
  const qs = query.toString(), hs = fragment.toString();
  try { history?.replaceState?.(null, "", `${loc.pathname}${qs ? `?${qs}` : ""}${hs ? `#${hs}` : ""}`); } catch { /* ignore */ }

  // Tokens in the fragment are never used: this app only uses the PKCE code.
  if (!fromQuery && !idless) return { id: null, error: "unsupported_flow" };
  const id = ID_RE.test(rawId || "") ? rawId : null;
  if (rawError) return { id, error: ERROR_RE.test(rawError) ? rawError : "link_error" };
  if (!id) return { id: null, error: "no_request" };
  if (!code || !CODE_RE.test(code)) return { id, error: "link_invalid" };

  if (read(session, PENDING_KEY)?.id === id) return { id, own: true, code };
  const parked = write(local, HANDOFF_KEY, { id, code, expiresAt: now() + HANDOFF_TTL_MS });
  return { id, own: false, parked };
}

/** The parked code for this tab's pending request, removed as it is taken (single use). */
export function takeHandoff({ session = safe("sessionStorage"), local = safe("localStorage"), now = () => Date.now() } = {}) {
  const h = read(local, HANDOFF_KEY);
  if (!h) return null;
  if (!(h.expiresAt > now()) || !ID_RE.test(h.id || "") || !CODE_RE.test(h.code || "")) { remove(local, HANDOFF_KEY); return null; }
  const pending = read(session, PENDING_KEY);
  if (pending?.id !== h.id) return null;            // another tab's request: leave it
  remove(local, HANDOFF_KEY);
  return h.code;
}

/** Is a code still parked for request `id`? (The landing tab watches this to know the other tab took it.) */
export function handoffWaiting(id, { local = safe("localStorage"), now = () => Date.now() } = {}) {
  const h = read(local, HANDOFF_KEY);
  if (h && !(h.expiresAt > now())) { remove(local, HANDOFF_KEY); return false; }
  return !!h && h.id === id;
}

/** Drop an expired parked code and an expired result (called at start-up). */
export function sweepHandoff({ local = safe("localStorage"), now = () => Date.now() } = {}) {
  const h = read(local, HANDOFF_KEY);
  if (h && !(h.expiresAt > now())) remove(local, HANDOFF_KEY);
  const r = read(local, RESULT_KEY);
  if (r && !(r.expiresAt > now())) remove(local, RESULT_KEY);
}

/** Drop a parked code for request `id` (sign-out: the request is abandoned). */
export function dropHandoff(id, { local = safe("localStorage") } = {}) {
  if (id && read(local, HANDOFF_KEY)?.id === id) remove(local, HANDOFF_KEY);
}

/** The requesting tab reports the outcome of a parked code (ok, or a fixed error code). */
export function reportHandoffResult(id, ok, code = null, { local = safe("localStorage"), now = () => Date.now() } = {}) {
  if (!ID_RE.test(id || "")) return;
  write(local, RESULT_KEY, { id, ok: ok === true, code: ok ? null : (ERROR_RE.test(code || "") ? code : "link_error"), expiresAt: now() + HANDOFF_TTL_MS });
}

/**
 * What the landing tab should say about request `id`:
 *   "waiting"   the code is still parked;
 *   "finishing" the requesting tab took it and has not reported yet;
 *   "ok"        the requesting tab signed in;
 *   "failed"    it tried and failed (`code` says why);
 *   "expired"   nobody reported before `until`.
 * The result record is removed once read as final.
 */
export function landingStatus(id, until, { local = safe("localStorage"), now = () => Date.now() } = {}) {
  const r = read(local, RESULT_KEY);
  if (r && r.id === id) {
    remove(local, RESULT_KEY);
    return r.ok === true ? { state: "ok" } : { state: "failed", code: ERROR_RE.test(r.code || "") ? r.code : "link_error" };
  }
  if (now() >= until) { if (read(local, HANDOFF_KEY)?.id === id) remove(local, HANDOFF_KEY); return { state: "expired" }; }
  return { state: handoffWaiting(id, { local, now }) ? "waiting" : "finishing" };
}

/** The address the Magic Link returns to: this page, with the request id. */
export function callbackUrl(id, loc = globalThis.location) {
  return `${loc.origin}${loc.pathname}?${CALLBACK_PARAM}=${id}`;
}

/** Text for a callback outcome (never the server's own description). */
export const CALLBACK_TEXT = {
  otp_expired: "That sign-in link has expired or was already used. Request a new one in Settings → Listening Vault.",
  access_denied: "That sign-in link was not accepted. Request a new one in Settings → Listening Vault.",
  no_request: "That sign-in link doesn't match a request from this browser. Request a new one in Settings → Listening Vault.",
  link_invalid: "That sign-in link is incomplete. Request a new one in Settings → Listening Vault.",
  link_expired: "That sign-in request is more than an hour old. Request a new link in Settings → Listening Vault.",
  rate_limited: "Too many sign-in attempts. Try again in a few minutes.",
  network: "No connection. Request a new link when you're back online.",
  superseded: "A newer sign-in replaced this one.",
  link_error: "Signing in didn't work. Request a new link in Settings → Listening Vault.",
  unsupported_flow: "That sign-in link used an unsupported flow and was ignored.",
  parked: "Sign-in link received. Go back to the Listening Mirror tab where you asked for it: it finishes signing in there. You can close this tab.",
  not_parked: "This browser blocks storage, so the link can't reach your other tab. Open the link in the browser and tab where you asked for it.",
  taken: "Signed in to the Listening Vault in your other tab. You can close this one.",
  finishing: "Your other tab picked up the sign-in link and is finishing…",
  failed: "Your other tab couldn't finish signing in. Request a new link in Settings → Listening Vault.",
  expired: "Your other tab didn't pick up the sign-in. Request a new link and open it in the same browser.",
};

function safe(name) {
  try { return globalThis[name] || null; } catch { return null; }
}
