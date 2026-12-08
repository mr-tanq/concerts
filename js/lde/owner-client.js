// owner-client.js — LDE.6 reviewed client for the Listening Vault's
// projection reads. THE ONLY module of the public site allowed to name an
// LDE projection RPC (enforced by scripts/lde-privacy-guard.test.mjs).
//
// Rules, all deliberate:
//   * read-only, closed allowlist: projection status, statistics, rankings
//     and the coverage report. No projection start or step, no Wrapped, no
//     affinity, no history, import, export or delete RPC;
//   * owner session only: the bearer token comes from owner-auth.js. No
//     request is sent without it, and no other credential is ever attached;
//   * nothing is persisted: fetch with cache "no-store" and credentials
//     "omit"; responses live in an in-memory cache keyed by the owner, which
//     is dropped on sign-out, on a change of owner, and whenever the
//     projection changes (invalidate());
//   * nothing is logged: errors carry a code only (the server's code without
//     its lde_ prefix, e.g. "projection_not_ready", or a transport code),
//     never a response body;
//   * other modules use the typed read methods (status, stats, top,
//     coverage) and never name an RPC themselves.

import { RELAY_URL, RELAY_ANON_KEY } from "../relay-config.js";
import { ownerAuth } from "./owner-auth.js";

export const READ_RPCS = Object.freeze(["lde_projection_status", "lde_stats", "lde_top", "lde_coverage_report"]);
const ALLOWED = new Set(READ_RPCS);

export class OwnerClientError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * @param {{ auth?: ReturnType<typeof ownerAuth>, fetch?: typeof fetch, url?: string, anonKey?: string,
 *           timeoutMs?: number, ttlMs?: number, now?: () => number }} [opts]
 */
export function createOwnerClient({
  auth = ownerAuth(),
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  url = RELAY_URL,
  anonKey = RELAY_ANON_KEY,
  timeoutMs = 12_000,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
} = {}) {
  const cache = new Map(); // key -> { at, value }; memory only
  let cacheOwner = null;
  const drop = () => { cache.clear(); cacheOwner = null; };
  auth.onChange(drop);

  async function rpc(fn, args) {
    const token = await auth.getAccessToken().catch((e) => { throw new OwnerClientError(e.code || "auth"); });
    if (!token) throw new OwnerClientError("signed_out");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(`${url}/rest/v1/rpc/${fn}`, {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
      });
    } catch (e) {
      throw new OwnerClientError(ctrl.signal.aborted ? "timeout" : "network");
    } finally { clearTimeout(timer); }
    if (!res.ok) {
      // PostgREST puts the raised code in "message"; keep only a known code.
      const body = await res.json().catch(() => null);
      const code = /^lde_[a-z_]+$/.test(body?.message || "") ? body.message.slice(4) : res.status === 401 ? "unauthorized" : `http_${res.status}`;
      throw new OwnerClientError(code);
    }
    return res.json();
  }

  const api = {
    /** Call one allowlisted read RPC with named arguments. Cached in memory per owner unless `fresh`. */
    async call(fn, args = {}, { fresh = false } = {}) {
      if (!ALLOWED.has(fn)) throw new OwnerClientError("rpc_not_allowed");
      const ownerId = auth.ownerId();
      if (!ownerId) { drop(); throw new OwnerClientError("signed_out"); }
      if (cacheOwner !== ownerId) { cache.clear(); cacheOwner = ownerId; }
      const cacheable = !fresh && fn !== "lde_projection_status"; // status is how a new projection is noticed: always fresh
      const key = `${fn}:${JSON.stringify(args)}`;
      const hit = cacheable && cache.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const value = await rpc(fn, args);
      // Signed out, or another owner signed in, while the request ran: discard.
      if (auth.ownerId() !== ownerId) throw new OwnerClientError("signed_out");
      if (cacheable) cache.set(key, { at: now(), value });
      return value;
    },
    /** Projection status of the active build (never cached). */
    status: () => api.call("lde_projection_status", {}),
    /** Statistics for a grain: all, year, month, week or day. `fresh` skips the cache (its meta says whether a rebuild is pending). */
    stats: (grain, { fresh = false } = {}) => api.call("lde_stats", { p_grain: grain }, { fresh }),
    /** Ranking of artists, tracks or albums for a period (all, YYYY, YYYY-MM, YYYY-MM-DD). */
    top: (kind, period, limit) => api.call("lde_top", { p_kind: kind, p_period: period, p_limit: limit }),
    /** Coverage, provenance and gaps per source. */
    coverage: () => api.call("lde_coverage_report", {}),
    /** Drop every cached response (the projection changed, or the owner asked to refresh). */
    invalidate: drop,
    /** Number of cached responses (tests and diagnostics; never their content). */
    get cachedEntries() { return cache.size; },
  };
  return api;
}

let shared = null;
/** The app's single owner client (bound to the app's owner session). */
export function ownerClient() {
  if (!shared) shared = createOwnerClient();
  return shared;
}
