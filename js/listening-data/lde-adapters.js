// lde-adapters.js — compatibility adapters from the Listening Vault's
// projection reads (LDE.5 RPC responses) to the views the existing Self UI
// already consumes. Pure functions: no network, no storage, no logging.
//
// What the vault can serve today (LDE.5 RPCs) and what it cannot:
//   served   hero totals, all-time and calendar-month artist rankings, top
//            tracks and albums, per-artist counts (top 500), per-artist top
//            tracks (from the top 500 tracks), measured listening time,
//            coverage, provenance
//   not yet  weekly per-artist series (Insights, editorial moments,
//            Listening Timeline) and recent plays: no projection RPC returns
//            them. Those sections keep the public snapshot. Adding them needs
//            a new projection RPC (a migration), which is a later step.
//
// Rules carried over from LDE.5, never weakened here:
//   * plays are the vault's plays (qualified + source_asserted). Indeterminate
//     plays are not added in;
//   * listening time is measured time only. Nothing is estimated: a play
//     without a measured duration adds no time, and the share of measured
//     plays travels with the figure;
//   * cross_source_reconciled = false is carried into the quality notes and
//     the months with more than one source are listed.

import { normalizeArtistKey } from "./provider.js";

export const LIMITS = Object.freeze({ topArtists: 12, topArtistsMonth: 8, topTracks: 12, topAlbums: 8, tracksPerArtist: 8, index: 500 });

const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function sumInto(map, key, n) {
  if (!key) return;
  map[key] = (map[key] || 0) + n;
}

/** Per-artist play counts keyed like identity.js does (collisions summed). */
export function countsIndex(items) {
  const out = {};
  for (const a of items || []) sumInto(out, normalizeArtistKey(a.name), Number(a.plays) || 0);
  return out;
}

/** Top tracks per artist (normalised artist key), at most `per` each, from a track ranking. */
export function tracksByArtist(items, per = LIMITS.tracksPerArtist) {
  const out = {};
  for (const t of items || []) {
    const k = normalizeArtistKey(t.artist);
    if (!k) continue;
    (out[k] ||= []);
    if (out[k].length < per) out[k].push({ name: t.name, playcount: Number(t.plays) || 0 });
  }
  return out;
}

/**
 * What a ranking used as an index covers. The RPCs return at most 500 items
 * (`entities` is how many exist). A truncated index must never read as
 * complete, and an entity missing from it must never read as zero plays:
 *   complete  every entity is in the index (entities known and ≤ items)
 *   indexed   items returned
 *   entities  entities that exist (null when the response does not say)
 *   floor     when truncated, the fewest plays in the index: an entity that
 *             is not indexed has at most this many (null when complete)
 */
export function indexInfo(top) {
  const items = Array.isArray(top?.items) ? top.items : [];
  const entities = num(top?.entities);
  const complete = !!top && Array.isArray(top.items) && entities !== null && entities <= items.length;
  const floor = complete || !items.length ? null : Math.min(...items.map((x) => Number(x.plays) || 0));
  return { complete, indexed: items.length, entities, floor };
}
const complete = (top) => indexInfo(top).complete;

/**
 * Coverage: earliest first day over all sources, gaps per source.
 * @returns {{ firstDay: string|null, lastDay: string|null, sources: Object }}
 */
export function coverageSummary(coverage) {
  const sources = {};
  let firstDay = null, lastDay = null;
  for (const [src, s] of Object.entries(coverage?.sources || {})) {
    sources[src] = {
      firstDay: s.first_day || null, lastDay: s.last_day || null,
      gapMonths: Array.isArray(s.gap_months) ? s.gap_months.length : 0,
      plays: num(s.plays), shareMeasured: num(s.share_measured),
    };
    if (s.first_day && (!firstDay || s.first_day < firstDay)) firstDay = s.first_day;
    if (s.last_day && (!lastDay || s.last_day > lastDay)) lastDay = s.last_day;
  }
  return { firstDay, lastDay, sources };
}

/** Quality block of a vault dataset, from the read metadata and the coverage report. */
export function ldeQuality({ meta, statsAll, coverage, status }) {
  const row = statsAll?.rows?.[0] || null;
  const cov = coverageSummary(coverage);
  const multi = Array.isArray(coverage?.months_with_multiple_sources) ? coverage.months_with_multiple_sources : [];
  const run = (status?.runs || []).find((r) => r.status === "complete" && r.build_id === status?.active_build_id) || null;
  const notes = [];
  if (meta?.needs_rebuild) notes.push("New listening is waiting for a rebuild: these figures are from the last projection.");
  if (meta?.cross_source_reconciled === false && Object.keys(cov.sources).length > 1)
    notes.push(`Sources are not reconciled yet: a play recorded by more than one source counts once per source${multi.length ? ` (${multi.length} month${multi.length === 1 ? "" : "s"} affected)` : ""}.`);
  const share = num(row?.share_measured);
  if (share !== null && share > 0 && share < 1) notes.push(`Listening time is measured for ${Math.round(share * 100)}% of plays; the others add no time.`);
  if (share === null || share === 0) notes.push("No play has a measured duration, so no listening time is shown.");
  if (row && Number(row.indeterminate) > 0) notes.push("Plays the sources cannot confirm (indeterminate) are not counted.");
  return {
    notes,
    crossSourceReconciled: meta?.cross_source_reconciled === true ? true : false,
    monthsWithMultipleSources: multi,
    duration: {
      shareMeasured: share,
      measuredMs: row ? num(row.listening_ms_measured) : null,
      measured: row ? num(row.listens_measured) : null,
      unmeasured: row ? num(row.listens_unmeasured) : null,
    },
    classes: row ? { plays: num(row.plays), qualified: num(row.qualified), sourceAsserted: num(row.source_asserted),
      indeterminate: num(row.indeterminate), notQualified: num(row.not_qualified) } : null,
    coverage: cov,
    provenance: meta ? {
      buildId: meta.build_id ?? null, runId: meta.projection_run_id ?? null, versions: meta.versions || null,
      timezone: meta.timezone || null, projectionHash: meta.projection_hash || run?.projection_hash || null,
      computedAt: meta.computed_at || run?.completed_at || null, needsRebuild: !!meta.needs_rebuild,
    } : null,
    caveats: Array.isArray(meta?.caveats) ? meta.caveats : [],
  };
}

/**
 * identity.json-compatible view from vault reads.
 * @param {{ statsAll, topArtists, topArtistsMonth, topTracks, topAlbums, coverage, meta, monthKey: string }} r
 */
export function ldeToIdentity(r) {
  const row = r.statsAll?.rows?.[0] || null;
  const cov = coverageSummary(r.coverage);
  const artists = r.topArtists?.items || [];
  const month = r.topArtistsMonth?.items || [];
  const toArtist = (a) => ({ name: a.name, playcount: Number(a.plays) || 0, url: null });
  return {
    $schema: "Listening Mirror Identity v1 (LDE view)",
    meta: {
      lastUpdated: r.meta?.computed_at || null,
      source: "lde",
      // One flag for both periods, as identity.js reads it: true only when
      // neither index is truncated. Otherwise an artist missing from an index
      // shows as "unavailable", never as 0 plays.
      artistCountsComplete: complete(r.topArtists) && complete(r.topArtistsMonth),
      // Per index detail. topTracksByArtist comes from the all-time track
      // ranking: when it is truncated, an artist with no listed track may
      // still have plays, and an artist's list may be shorter than its own top 8.
      indexes: {
        artistsOverall: indexInfo(r.topArtists),
        artistsMonth: indexInfo(r.topArtistsMonth),
        tracks: indexInfo(r.topTracks),
      },
      artistTracksComplete: complete(r.topTracks),
      monthPeriod: r.monthKey,
      timezone: r.meta?.timezone || null,
    },
    profile: { totalScrobbles: row ? Number(row.plays) || 0 : 0, registeredAt: cov.firstDay ? `${cov.firstDay}T00:00:00.000Z` : null, url: null },
    // Measured time only, with the share of plays it covers (never an estimate).
    listening: {
      measuredMs: row ? num(row.listening_ms_measured) : null,
      shareMeasured: row ? num(row.share_measured) : null,
    },
    topArtistsOverall: artists.slice(0, LIMITS.topArtists).map(toArtist),
    topArtistsMonth: month.slice(0, LIMITS.topArtistsMonth).map(toArtist),
    artistCounts: { overall: countsIndex(artists), month: countsIndex(month) },
    topTracksByArtist: tracksByArtist(r.topTracks?.items),
    topTracks: (r.topTracks?.items || []).slice(0, LIMITS.topTracks)
      .map((t) => ({ name: t.name, artist: t.artist, playcount: Number(t.plays) || 0, url: null })),
    topAlbums: (r.topAlbums?.items || []).slice(0, LIMITS.topAlbums)
      .map((a) => ({ name: a.name, artist: a.artist, playcount: Number(a.plays) || 0, url: null, image: null })),
    recentTracks: [],
  };
}

/** Calendar month key (YYYY-MM) of `now` in an IANA time zone (the projection's). */
export function monthKeyIn(now, timeZone) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit" })
      .formatToParts(now).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}`;
  } catch {
    return now.toISOString().slice(0, 7);
  }
}
