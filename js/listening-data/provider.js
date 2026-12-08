// provider.js — the listening-data provider interface for Self, Insights
// and the Listening Timeline (LDE.6).
//
// A provider turns one source of listening data into a ListeningDataset.
// The existing UI components are not changed to read a new model: every
// dataset carries COMPATIBILITY VIEWS in the exact shapes they already
// consume, so renderHero, renderExplore, openArtistSheet, computeInsights
// and computeListeningLife keep working unmodified.
//
// /**
//  * @typedef {"snapshot"|"lde"} SourceId
//  *
//  * @typedef {Object} ListeningDataset
//  * @property {SourceId} source
//  * @property {"ok"|"stale"|"empty"|"not_ready"|"projecting"|"signed_out"|"error"} state
//  * @property {Object|null} identity    identity.json-compatible view (hero, rankings, artist sheets)
//  * @property {Object|null} timeseries  listening-timeseries.json-compatible view (Insights, Timeline),
//  *                                     or null when the source cannot provide it
//  * @property {Set<Capability>} capabilities  what this dataset can serve
//  * @property {Quality} quality         coverage, freshness, reconciliation, durations, provenance
//  *
//  * @typedef {"hero"|"rankings"|"artistCounts"|"artistTracks"|"weeklyArtistSeries"|"recentTracks"} Capability
//  *
//  * @typedef {Object} Quality
//  * @property {string[]} notes          short, plain-language notes for the owner (no data values)
//  * @property {boolean|null} crossSourceReconciled  null when not applicable (single public source)
//  * @property {string[]} monthsWithMultipleSources
//  * @property {{ shareMeasured: number|null, measuredMs: number|null, unmeasured: number|null }} duration
//  * @property {Object} coverage         per source: first/last day, gap months
//  * @property {Object} provenance       build, run, versions, time zone, projection hash, computed at
//  *
//  * @typedef {Object} ListeningProvider
//  * @property {SourceId} id
//  * @property {(opts?: { signal?: AbortSignal, now?: Date }) => Promise<ListeningDataset>} load
//  */
//
// The Self page asks for a SelfView (see index.js): per section, which
// dataset serves it. A section is served by the vault only when the vault's
// dataset has that capability AND its state is usable; otherwise by the
// snapshot. Concert features (discovery suggestions, the going-season
// listening window) are not part of the Self view and keep reading the
// snapshot.

export const CAPABILITIES = Object.freeze(["hero", "rankings", "artistCounts", "artistTracks", "weeklyArtistSeries", "recentTracks"]);

/** Self sections and the capability each one needs. */
export const SECTIONS = Object.freeze({
  hero: "hero",
  rankings: "rankings",
  artistSheet: "artistCounts",
  moments: "weeklyArtistSeries",
  timeline: "weeklyArtistSeries",
  insights: "weeklyArtistSeries",
});

/** States in which a vault dataset may be shown. "stale" is shown with a note. */
export const USABLE_STATES = Object.freeze(["ok", "stale"]);

/** Normalised artist key, the same rule as identity.js (lowercase, no diacritics, single spaces). */
export function normalizeArtistKey(name) {
  return (name || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}
