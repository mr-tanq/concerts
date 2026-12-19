// lde-provider.js — the private Listening Vault as a listening-data provider
// (LDE.6). Reads the owner's projection of the ACTIVE build through the
// reviewed owner client (js/lde/owner-client.js) and adapts it to the views
// the Self UI already uses. It never writes, never starts a projection, and
// never stores a response: the client keeps them in memory only.
//
// States (ListeningDataset.state):
//   signed_out  no owner session: nothing is requested
//   empty       the vault has no active build, or the build has no plays
//   not_ready   a build exists but no complete projection of it
//   projecting  a projection of the active build is running
//   stale       a complete projection exists, but new listening is waiting
//               for a rebuild (shown, with a note)
//   ok          complete and current
//   error       anything else (a code only; never a response body)
//
// Projection consistency. The reads run in parallel, and a new projection
// can complete between them. Every read names the projection it expects
// (build id, run id and hash of the complete run that the status reported),
// the client refuses and never caches a response from another projection,
// and the provider checks every response's meta again before adapting. A
// mixed set is never rendered: the provider drops the cache, reads the status
// again and retries once; if the projection is still moving it returns
// "projecting" (the snapshot stays on screen).
//
// Weekly series (LDE.6b). Read in the same consistent attempt, page by page,
// each page checked against the expected projection. It is used only when
// every page was read and the adapter validated it; otherwise the dataset
// carries no timeseries (quality.weekly.state says why) and Insights,
// editorial moments and the Listening Timeline keep the public snapshot. A
// partial series is never shown, so missing weeks are never read as 0 plays.

import { ldeToIdentity, ldeQuality, monthKeyIn, LIMITS, WEEKLY, weeklyToTimeseries } from "./lde-adapters.js";

const unusable = (state, extra = {}) => ({
  source: "lde", state, identity: null, timeseries: null, capabilities: new Set(),
  quality: { notes: [], crossSourceReconciled: false, monthsWithMultipleSources: [], duration: {}, classes: null, coverage: {}, provenance: null, caveats: [] },
  ...extra,
});

/**
 * @param {{ client: { status(), stats(grain), top(kind, period, limit), coverage(), invalidate?() }, isSignedIn: () => boolean }} deps
 */
const mismatch = () => Object.assign(new Error("projection_mismatch"), { code: "projection_mismatch" });

/**
 * Every page of the weekly series of the expected projection, bounded by
 * WEEKLY.maxPages. Returns { pages } when every page was read, or { state }
 * saying why not (never a partial series). A projection change or a run
 * that is no longer ready is thrown, so the whole load retries.
 */
async function readWeekly(client, o, expect, firstPage = null) {
  if (typeof client.weeklySeries !== "function") return { state: "unsupported" };
  const pages = [];
  let cursor = 0;
  try {
    for (let i = 0; i < WEEKLY.maxPages; i++) {
      const p = await (i === 0 && firstPage ? firstPage : client.weeklySeries(cursor, WEEKLY.pageLimit, o));
      if (!sameProjection([p], expect)) throw mismatch();
      if (p.available === false) return { state: p.reason === "weekly_not_projected" ? "not_projected" : "unavailable" };
      pages.push(p);
      if (p.next_cursor === null || p.next_cursor === undefined) return { pages };
      if (!(p.next_cursor > cursor)) return { state: "incomplete" };
      cursor = p.next_cursor;
    }
    return { state: "too_large" };   // capacity protection: never a partial series
  } catch (e) {
    if (e.code === "projection_mismatch" || e.code === "projection_not_ready" || e.code === "superseded") throw e;
    return { state: "error" };
  }
}

/** Every response carries the same build, run and hash as the expected projection. */
export function sameProjection(responses, expect) {
  const keys = ["build_id", "projection_run_id", "projection_hash"];
  return responses.every((x) => !!x?.meta && keys.every((k) => expect[k] != null && String(x.meta[k] ?? "") === String(expect[k])));
}

// These four small rankings use the server's measured-time order, not a
// re-sort of the truncated play lists. A transient failure must not take
// ordinary play rankings or the weekly series away. A moving projection or
// session, however, invalidates the entire attempt just like any other read.
async function readMeasured(client, o, expect, monthKey) {
  const requests = [
    ["artistsOverall", "artist", "all", LIMITS.topArtists],
    ["artistsMonth", "artist", monthKey, LIMITS.topArtistsMonth],
    ["tracks", "track", "all", LIMITS.topTracks],
    ["albums", "album", "all", LIMITS.topAlbums],
  ];
  const results = await Promise.allSettled(requests.map(async ([key, kind, period, limit]) => {
    const response = await client.top(kind, period, limit, { ...o, order: "ms" });
    if (!sameProjection([response], expect)) throw mismatch();
    if (response.order !== "ms" || response.kind !== kind || response.period !== period
        || !Array.isArray(response.items) || response.items.length > limit
        || response.items.some((x, i) => !Number.isSafeInteger(x?.listening_ms_measured)
          || x.listening_ms_measured < 0 || !Number.isSafeInteger(x.plays) || x.plays <= 0
          || typeof x.name !== "string" || (kind !== "artist" && typeof x.artist !== "string")
          || (i > 0 && x.listening_ms_measured > response.items[i - 1].listening_ms_measured)))
      throw new Error("measured_ranking_invalid");
    return [key, response];
  }));
  for (const result of results) {
    if (result.status === "rejected" && ["projection_mismatch", "projection_not_ready", "superseded"].includes(result.reason?.code))
      throw result.reason;
  }
  if (results.some((r) => r.status === "rejected")) return { state: "unavailable" };
  return { state: "complete", rankings: Object.fromEntries(results.map((r) => r.value)) };
}

function buildDataset(r, status) {
  const identity = ldeToIdentity(r);
  const quality = ldeQuality({ meta: r.meta, statsAll: r.statsAll, coverage: r.coverage, status });
  if (r.measured?.state === "unavailable") quality.notes.push("Measured-time rankings are temporarily unavailable; play rankings are unchanged.");
  if (!(identity.profile.totalScrobbles > 0)) return unusable("empty", { quality });
  const capabilities = new Set(["hero", "rankings", "artistCounts", "artistTracks"]);
  // Weekly series: complete, or not used at all (the snapshot serves
  // stories, the timeline and Insights, with a note saying why).
  let timeseries = null;
  if (r.weekly.pages) {
    try {
      const w = weeklyToTimeseries(r.weekly.pages, { computedAt: r.meta?.computed_at || null });
      timeseries = w.timeseries;
      capabilities.add("weeklyArtistSeries");
      quality.weekly = { state: "complete", ...w.info };
      if (w.info.confirmedWeeks === 0)
        quality.notes.push("No import declares its period complete, so no week is confirmed: stories that rest on silence (a return after a gap, a quiet period, “barely listened before” a show) are not told.");
      else if (w.info.uncoveredWeeks > 0)
        quality.notes.push(`${w.info.uncoveredWeeks} week${w.info.uncoveredWeeks === 1 ? " is" : "s are"} without declared complete coverage: shown as unknown, never as silence, and no story spans ${w.info.uncoveredWeeks === 1 ? "it" : "them"}.`);
      if (w.info.unconfirmedWeeks > 0)
        quality.notes.push(`${w.info.unconfirmedWeeks} week${w.info.unconfirmedWeeks === 1 ? " has" : "s have"} plays but no confirmed source coverage: artists without plays there are unknown, not silent.`);
    } catch (e) {
      quality.weekly = { state: e.code || "incomplete" };
    }
  } else {
    quality.weekly = { state: r.weekly.state };
  }
  return {
    source: "lde",
    state: r.meta?.needs_rebuild ? "stale" : "ok",
    identity,
    timeseries,
    capabilities,
    quality,
    years: (r.statsYear?.rows || []).map((y) => ({ year: Number(y.period), plays: Number(y.plays) || 0 })),
  };
}

export function createLdeProvider({ client, isSignedIn }) {
  let lastHash = null;
  return {
    id: "lde",
    async load({ now = new Date(), onProgress } = {}) {
      if (!isSignedIn()) return unusable("signed_out");
      let status, r = null;
      for (let attempt = 0; attempt < 2 && !r; attempt++) {
        try { status = await client.status(); }
        catch (e) { return unusable("error", { error: e.code || "error" }); }

        if (!status?.active_build_id) return unusable("empty");
        // The run the reads use: the latest complete run of the active build
        // (the server's rule, lde._proj_ready).
        const run = (status.runs || []).filter((x) => x.build_id === status.active_build_id && x.status === "complete")
          .sort((a, b) => Number(b.run_id) - Number(a.run_id))[0];
        if (!status.ready || !run) {
          const building = (status.runs || []).some((x) => x.build_id === status.active_build_id && x.status === "building");
          return unusable(building ? "projecting" : "not_ready");
        }
        const expect = { build_id: run.build_id, projection_run_id: run.run_id, projection_hash: run.projection_hash };
        if (expect.projection_run_id == null || !expect.projection_hash) return unusable("error", { error: "projection_unidentified" });
        // A new projection replaces every cached read.
        if (lastHash && run.projection_hash !== lastHash) client.invalidate?.();
        lastHash = run.projection_hash;

        const monthKey = monthKeyIn(now, run.timezone);
        const o = { projection: expect };
        try {
          const [statsAll, statsYear, topArtists, topArtistsMonth, topTracks, topAlbums, coverage] = await Promise.all([
            client.stats("all", { ...o, fresh: true }),   // its meta carries needs_rebuild: never from the cache
            client.stats("year", o),
            client.top("artist", "all", LIMITS.index, o),
            client.top("artist", monthKey, LIMITS.index, o),
            client.top("track", "all", LIMITS.index, o),
            client.top("album", "all", LIMITS.topAlbums, o),
            client.coverage(o),
          ]);
          const all = { statsAll, statsYear, topArtists, topArtistsMonth, topTracks, topAlbums, coverage };
          // Checked here as well as in the client: one projection, or nothing.
          if (!sameProjection(Object.values(all), expect)) throw mismatch();
          // All basic reads have already passed the same-projection check.
          // Let the owner see those figures before the larger paged series.
          const hasMeasured = Number(statsAll?.rows?.[0]?.listening_ms_measured) > 0;
          // Overlap just the first weekly page with the four measured-time
          // rankings. Further pages remain sequential, and the basic view
          // can still appear before the first page finishes.
          const firstPage = hasMeasured && typeof client.weeklySeries === "function"
            ? Promise.resolve().then(() => client.weeklySeries(0, WEEKLY.pageLimit, o)) : null;
          // Attach a handler immediately: the prefetched page can reject
          // before the measured reads finish. readWeekly handles the error.
          firstPage?.catch(() => {});
          let measured;
          try {
            measured = hasMeasured ? await readMeasured(client, o, expect, monthKey) : { state: "no_duration" };
          } catch (e) {
            // Drain the single in-flight page before invalidating/retrying;
            // do not fetch more weekly pages for an invalid measured run.
            await firstPage?.catch(() => {});
            throw e;
          }
          const basic = { ...all, meta: statsAll?.meta, monthKey, measured, weekly: { state: "loading" } };
          if (typeof onProgress === "function" && typeof client.weeklySeries === "function") {
            const partial = buildDataset(basic, status);
            if (partial.identity) onProgress(partial);
          }
          // No incomplete weekly data is ever published.
          const weekly = await readWeekly(client, o, expect, firstPage);
          r = { ...basic, weekly };
        } catch (e) {
          // The projection changed between the status and the reads: drop
          // every cached read and try once more from a fresh status.
          if (e.code === "projection_mismatch" || e.code === "projection_not_ready") {
            onProgress?.(null);
            client.invalidate?.();
            lastHash = null;
            if (attempt === 0) continue;
            return unusable(e.code === "projection_not_ready" ? "not_ready" : "projecting");
          }
          onProgress?.(null);
          return unusable("error", { error: e.code || "error" });
        }
      }

      return buildDataset(r, status);
    },
  };
}
