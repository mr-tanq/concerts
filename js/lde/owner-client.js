// owner-client.js — LDE.6 reviewed client for the Listening Vault's
// projection reads. THE ONLY module of the public site allowed to name an
// LDE projection RPC (enforced by scripts/lde-privacy-guard.test.mjs).
//
// Rules, all deliberate:
//   * read-only generic allowlist (plus a typed private suggestion visibility method): projection status, statistics, rankings,
//     the coverage report, the weekly artist series (LDE.6b) and the
//     owner's listening history (LDE.6c, read-only, never cached) and the
//     yearly Wrapped document (LDE.7). No projection start or step, no affinity, no import, export
//     or delete RPC. The one decision written is "exclude this play" (and its
//     undo), through the typed excludePlay / restorePlay below;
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
//     coverage, weeklySeries, history) and never name an RPC themselves;
//   * session-bound: a response is used only if the owner session's epoch is
//     unchanged since the request started. After a sign-out, a new sign-in
//     (even by the same owner) or a rejected refresh it is discarded, never
//     cached and never returned ("superseded");
//   * projection-bound: a read can name the projection it expects (build,
//     run and hash). A response from any other projection is never cached
//     and never returned ("projection_mismatch"), and a cached entry from
//     another projection is dropped instead of served.

import { RELAY_URL, RELAY_ANON_KEY } from "../relay-config.js";
import { ownerAuth } from "./owner-auth.js";

export const READ_RPCS = Object.freeze(["lde_projection_status", "lde_stats", "lde_top", "lde_coverage_report", "lde_weekly_artist_series", "lde_listening_history", "lde_wrapped", "lde_similarity_read", "lde_similarity_hidden_read", "lde_artist_tracks_around"]);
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
  const pending = new Map(); // same-session, same-projection cacheable RPCs in flight
  let cacheEpoch = null;   // the session epoch the cache belongs to
  let cacheGen = 0;        // bumps on every drop: a response requested before it is not cached
  const drop = () => { cache.clear(); pending.clear(); cacheEpoch = null; cacheGen++; };
  auth.onChange(drop);
  const epochOf = () => (typeof auth.epoch === "function" ? auth.epoch() : auth.ownerId());

  async function rpc(fn, args, epoch) {
    const token = await auth.getAccessToken().catch((e) => { throw new OwnerClientError(e.code || "auth"); });
    if (epochOf() !== epoch) throw new OwnerClientError("superseded");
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

  /** Does a response belong to the expected projection? */
  const matches = (value, expect) => !expect || ["build_id", "projection_run_id", "projection_hash"]
    .every((k) => expect[k] !== undefined && expect[k] !== null && String(value?.meta?.[k] ?? "") === String(expect[k]));

  const api = {
    /** Call one allowlisted read RPC with named arguments. Cached in memory per owner unless `fresh`. */
    async call(fn, args = {}, { fresh = false, projection = null } = {}) {
      if (!ALLOWED.has(fn)) throw new OwnerClientError("rpc_not_allowed");
      const ownerId = auth.ownerId();
      if (!ownerId) { drop(); throw new OwnerClientError("signed_out"); }
      const epoch = epochOf();
      if (cacheEpoch !== epoch) { cache.clear(); pending.clear(); cacheEpoch = epoch; cacheGen++; }
      // Status is how a new projection is noticed, and history must show a
      // play the moment it is uploaded: both always fresh, never cached.
      const cacheable = !fresh && fn !== "lde_projection_status" && fn !== "lde_listening_history";
      const key = `${fn}:${JSON.stringify(args)}`;
      const hit = cacheable && cache.get(key);
      if (hit && now() - hit.at < ttlMs) {
        if (matches(hit.value, projection)) return hit.value;
        cache.delete(key);                 // from another projection: never served
      }
      const gen = cacheGen;
      // Coalesce only identical cacheable reads with the same projection
      // expectation. Fresh reads (including status and history) stay separate.
      const pendingKey = cacheable ? JSON.stringify([ownerId, key, projection ?
        [projection.build_id, projection.projection_run_id, projection.projection_hash].map(v => v == null ? null : String(v)) : null]) : null;
      let request = cacheable ? pending.get(pendingKey) : null;
      if (!request) {
        request = rpc(fn, args, epoch);
        if (cacheable) pending.set(pendingKey, request);
      }
      try {
        const value = await request;
        // Every waiter still validates its own session and projection.
        if (epochOf() !== epoch || auth.ownerId() !== ownerId) throw new OwnerClientError("superseded");
        if (!matches(value, projection)) throw new OwnerClientError("projection_mismatch");
        if (cacheable && gen === cacheGen) cache.set(key, { at: now(), value });
        return value;
      } finally {
        // An older request may finish after invalidate() and a new request.
        // Never detach the newer entry, and never keep failed requests.
        if (cacheable && pending.get(pendingKey) === request) pending.delete(pendingKey);
      }
    },
    /** Projection status of the active build (never cached). */
    status: () => api.call("lde_projection_status", {}),
    /** Statistics for a grain: all, year, month, week or day. `fresh` skips the cache (its meta says whether a rebuild is pending). */
    stats: (grain, { fresh = false, projection = null } = {}) => api.call("lde_stats", { p_grain: grain }, { fresh, projection }),
    /** Ranking of artists, tracks or albums for a period (all, YYYY, YYYY-MM, YYYY-MM-DD). */
    top: (kind, period, limit, { fresh = false, projection = null, order = "plays" } = {}) => {
      if (!["plays", "ms"].includes(order)) throw new OwnerClientError("bad_order");
      // Keep the existing default call shape; the cache key includes p_order
      // for the distinct measured-time ranking.
      return api.call("lde_top", { p_kind: kind, p_period: period, p_limit: limit,
        ...(order === "ms" ? { p_order: "ms" } : {}) }, { fresh, projection });
    },
    /** Coverage, provenance and gaps per source. */
    coverage: ({ fresh = false, projection = null } = {}) => api.call("lde_coverage_report", {}, { fresh, projection }),
    /** One page of the weekly artist series (artists by all-time rank from `cursor`; at most `limit`, server-bounded). */
    weeklySeries: (cursor, limit, { fresh = false, projection = null } = {}) =>
      api.call("lde_weekly_artist_series", { p_cursor: cursor, p_limit: limit }, { fresh, projection }),
    /**
     * One page of the owner's listening history (LDE.6c): raw observations,
     * newest first, with what the active build made of each. Never cached:
     * a play uploaded a moment ago appears on the next read.
     * @param {{ cursor?: string|null, limit?: number, from?: string|null, to?: string|null,
     *           sources?: string[]|null, timezone?: string }} [q]
     */
    history: ({ cursor = null, limit = 50, from = null, to = null, sources = null, timezone = "UTC" } = {}) =>
      api.call("lde_listening_history", { p_cursor: cursor, p_limit: limit, p_from: from, p_to: to,
        p_sources: sources && sources.length ? sources : null, p_timezone: timezone }, { fresh: true }),
    /**
     * Wrapped (LDE.7): with no year, the years that have one; with a year,
     * that year's document. Bound to `projection` like the other reads.
     */
    wrapped: (year = null, { fresh = false, projection = null } = {}) =>
      api.call("lde_wrapped", { p_year: year ?? null }, { fresh, projection }),
    /**
     * LM 2.0 Setlist You Lived: counted plays of the songs of these artists
     * (at most 8 names) before, around and after one night. Cached in memory
     * like the other reads; bound to `projection` only through the build.
     */
    tracksAround: (artists, night, limit = 300) =>
      api.call("lde_artist_tracks_around", { p_artists: artists, p_night: night, p_limit: limit }),
    /** Fresh owner-only derived similarity cache; no browser writes. */
    similarityEntries: () => api.call("lde_similarity_read", {}, { fresh: true }),
    hiddenSuggestions: () => api.call("lde_similarity_hidden_read", {}, { fresh: true }),
    // The only write here changes a private suggestion's visibility.
    // Generic call() remains read-only. No history or projection mutations.
    async hideSuggestion(eventId, endDate, hidden) {
      const ownerId = auth.ownerId(), epoch = epochOf();
      if (!ownerId) throw new OwnerClientError("signed_out");
      if (typeof eventId !== "string" || !/^rec-(podiuminfo|festivalinfo|officialfestival)-[A-Za-z0-9._:-]{1,140}$/.test(eventId) ||
          typeof endDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || typeof hidden !== "boolean")
        throw new OwnerClientError("bad_suggestion");
      const value = await rpc("lde_similarity_hide", { p_event_id: eventId, p_end_date: endDate, p_hidden: hidden }, epoch);
      if (epochOf() !== epoch || auth.ownerId() !== ownerId) throw new OwnerClientError("superseded");
      return value;
    },
    // History: the owner marks a play as not music. The only kind ever sent
    // is exclude_observation; the raw observation is kept, the next build
    // leaves it out, and the decision can be revoked. Generic call() stays read-only.
    async excludePlay(observationId) {
      const ownerId = auth.ownerId(), epoch = epochOf();
      if (!ownerId) throw new OwnerClientError("signed_out");
      if (!Number.isSafeInteger(observationId) || observationId < 1) throw new OwnerClientError("bad_play");
      const value = await rpc("lde_decide", { p_kind: "exclude_observation", p_observation_id: observationId }, epoch);
      if (epochOf() !== epoch || auth.ownerId() !== ownerId) throw new OwnerClientError("superseded");
      drop();
      return value;
    },
    async restorePlay(decisionId) {
      const ownerId = auth.ownerId(), epoch = epochOf();
      if (!ownerId) throw new OwnerClientError("signed_out");
      if (!Number.isSafeInteger(decisionId) || decisionId < 1) throw new OwnerClientError("bad_decision");
      const value = await rpc("lde_decision_revoke", { p_decision: decisionId }, epoch);
      if (epochOf() !== epoch || auth.ownerId() !== ownerId) throw new OwnerClientError("superseded");
      drop();
      return value;
    },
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
