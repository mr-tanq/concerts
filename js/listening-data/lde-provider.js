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

import { ldeToIdentity, ldeQuality, monthKeyIn, LIMITS } from "./lde-adapters.js";

const unusable = (state, extra = {}) => ({
  source: "lde", state, identity: null, timeseries: null, capabilities: new Set(),
  quality: { notes: [], crossSourceReconciled: false, monthsWithMultipleSources: [], duration: {}, classes: null, coverage: {}, provenance: null, caveats: [] },
  ...extra,
});

/**
 * @param {{ client: { status(), stats(grain), top(kind, period, limit), coverage(), invalidate?() }, isSignedIn: () => boolean }} deps
 */
export function createLdeProvider({ client, isSignedIn }) {
  let lastHash = null;
  return {
    id: "lde",
    async load({ now = new Date() } = {}) {
      if (!isSignedIn()) return unusable("signed_out");
      let status;
      try { status = await client.status(); }
      catch (e) { return unusable("error", { error: e.code || "error" }); }

      if (!status?.active_build_id) return unusable("empty");
      const run = (status.runs || []).find((r) => r.build_id === status.active_build_id && r.status === "complete");
      if (!status.ready || !run) {
        const building = (status.runs || []).some((r) => r.build_id === status.active_build_id && r.status === "building");
        return unusable(building ? "projecting" : "not_ready");
      }
      // A new projection replaces every cached read.
      if (lastHash && run.projection_hash !== lastHash) client.invalidate?.();
      lastHash = run.projection_hash;

      const monthKey = monthKeyIn(now, run.timezone);
      let r;
      try {
        const [statsAll, statsYear, topArtists, topArtistsMonth, topTracks, topAlbums, coverage] = await Promise.all([
          client.stats("all", { fresh: true }),   // its meta carries needs_rebuild: never from the cache
          client.stats("year"),
          client.top("artist", "all", LIMITS.index),
          client.top("artist", monthKey, LIMITS.index),
          client.top("track", "all", LIMITS.index),
          client.top("album", "all", LIMITS.topAlbums),
          client.coverage(),
        ]);
        r = { statsAll, statsYear, topArtists, topArtistsMonth, topTracks, topAlbums, coverage, meta: statsAll?.meta, monthKey };
      } catch (e) {
        // The build can change between the status and the reads.
        if (e.code === "projection_not_ready") return unusable("not_ready");
        return unusable("error", { error: e.code || "error" });
      }

      const identity = ldeToIdentity(r);
      const quality = ldeQuality({ meta: r.meta, statsAll: r.statsAll, coverage: r.coverage, status });
      if (!(identity.profile.totalScrobbles > 0)) return unusable("empty", { quality });
      const capabilities = new Set(["hero", "rankings", "artistCounts", "artistTracks"]);
      return {
        source: "lde",
        state: r.meta?.needs_rebuild ? "stale" : "ok",
        identity,
        timeseries: null,            // no weekly per-artist series in LDE.5: Insights/Timeline keep the snapshot
        capabilities,
        quality,
        years: (r.statsYear?.rows || []).map((y) => ({ year: Number(y.period), plays: Number(y.plays) || 0 })),
      };
    },
  };
}
