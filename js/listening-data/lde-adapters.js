// lde-adapters.js — compatibility adapters from the Listening Vault's
// projection reads (LDE.5 RPC responses) to the views the existing Self UI
// already consumes. Pure functions: no network, no storage, no logging.
//
// What the vault can serve (LDE.5 and LDE.6b RPCs) and what it cannot:
//   served   hero totals, all-time and calendar-month artist rankings, top
//            tracks and albums, per-artist counts (top 500), per-artist top
//            tracks (from the top 500 tracks), measured listening time,
//            coverage, provenance, and (LDE.6b) the complete weekly
//            per-artist series for Insights, editorial moments and the
//            Listening Timeline, in Sunday 12:00 UTC weeks
//   not yet  recent plays: those keep the public snapshot.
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

// ---------------------------------------------------------------- weekly series (LDE.6b)
//
// Weekly-series RPC pages (owner client weeklySeries) → the shape of data/listening-timeseries.json
// that computeListeningLife, selectEditorialMoments and computeInsights read:
//   { meta: { weekStarts: [...], lastUpdated, ... }, artists: { key: { name, weeks: { "YYYY-MM-DD": plays } } } }
// Weeks are the legacy snapshot's: Sunday 12:00 UTC to Sunday 12:00 UTC,
// keyed by the Sunday.
//
// Never zero for something unknown:
//   * the series is used only when EVERY page was read (ranks 1..entities,
//     contiguous, the last page's next_cursor null) and every artist's weeks
//     add up to its all-time plays; otherwise it is not used at all;
//   * a week in weekStarts with no entry for an artist is a confirmed 0 only
//     where some source covers it (inside a source's first and last day, and
//     not wholly in its gap months). Other weeks are LEFT OUT of weekStarts
//     (unknown for everyone), or, when they hold observed plays, listed in
//     meta.unconfirmedWeekStarts (unknown for artists without plays there).
//     The components (insights.js weekCoverage) never bridge an unknown
//     week and never read it as silence.

export const WEEKLY = Object.freeze({ pageLimit: 500, maxPages: 60 });
const WEEK_MS = 604_800_000;
const addWeeks = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * WEEK_MS).toISOString().slice(0, 10);

export class WeeklySeriesError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** The legacy week key of an instant: the Sunday of [Sunday 12:00 UTC, next Sunday 12:00 UTC). */
export function legacyWeekOf(iso) {
  const d = new Date(Date.parse(iso) - 12 * 3_600_000);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

/**
 * Weeks some source covers: the Sunday (12:00 UTC) falls inside a source's
 * [first_day, last_day + 1 day), and the week is not entirely inside that
 * source's gap months (months without any listen from it, which the coverage
 * report says are never filled in). Days in the coverage report are local; a
 * day of slack on each side keeps a week at a source's edge.
 */
function coveredBy(coverage) {
  const spans = Object.values(coverage?.sources || {})
    .filter((s) => s?.first_day && s?.last_day)
    .map((s) => ({
      lo: Date.parse(`${s.first_day}T00:00:00Z`) - 86_400_000 - WEEK_MS,
      hi: Date.parse(`${s.last_day}T00:00:00Z`) + 2 * 86_400_000,
      gaps: new Set(Array.isArray(s.gap_months) ? s.gap_months : []),
    }));
  return (week) => {
    const t = Date.parse(`${week}T12:00:00Z`);
    const months = [new Date(t), new Date(t + WEEK_MS - 1)].map((d) => d.toISOString().slice(0, 7));
    return spans.some((sp) => t >= sp.lo && t < sp.hi && !months.every((m) => sp.gaps.has(m)));
  };
}

/**
 * Build the timeseries view from every page of the weekly series.
 * @returns {{ timeseries: object, info: { artists: number, pairs: number, weeks: number, uncoveredWeeks: number, multiSourceWeeks: number } }}
 * @throws {WeeklySeriesError} not_projected | incomplete | inconsistent
 */
export function weeklyToTimeseries(pages, { coverage = null, computedAt = null } = {}) {
  if (!pages?.length) throw new WeeklySeriesError("incomplete");
  if (pages.some((p) => p?.available === false)) throw new WeeklySeriesError("not_projected");
  const total = pages[0].entities;
  if (!Number.isInteger(total)) throw new WeeklySeriesError("incomplete");
  const ranks = pages.flatMap((p) => (p.artists || []).map((a) => a.rank));
  if (ranks.length !== total || ranks.some((r, i) => r !== i + 1) || pages.at(-1).next_cursor !== null
      || pages.some((p) => p.entities !== total)) throw new WeeklySeriesError("incomplete");

  const artists = {};
  let pairs = 0;
  let multiSourceWeeks = 0;
  for (const p of pages) {
    for (const a of p.artists) {
      const weeks = {};
      let sum = 0;
      for (const [wy, wk, plays, srcs] of a.weeks || []) {
        const base = p.week_years?.[String(wy)];
        if (!base || !Array.isArray(wk) || wk.length !== plays?.length) throw new WeeklySeriesError("inconsistent");
        wk.forEach((i, j) => {
          const n = Number(plays[j]) || 0;
          weeks[addWeeks(base, i)] = n;
          sum += n; pairs++;
          const m = Number(srcs?.[j]) || 0;
          if (m & (m - 1)) multiSourceWeeks++;
        });
      }
      if (sum !== Number(a.plays)) throw new WeeklySeriesError("inconsistent");
      const key = normalizeArtistKey(a.name);
      if (!key) continue;
      const prev = artists[key];
      if (!prev) { artists[key] = { name: a.name, weeks, plays: sum }; continue; }
      // Two vault artists with the same display key (as identity.js sums counts): add their weeks.
      for (const [w, n] of Object.entries(weeks)) prev.weeks[w] = (prev.weeks[w] || 0) + n;
      if (sum > prev.plays) prev.name = a.name;
      prev.plays += sum;
    }
  }

  const first = pages[0].first_week, last = pages[0].last_week;
  const covered = coveredBy(coverage);
  const weekStarts = [];
  let uncoveredWeeks = 0;
  if (first && last) {
    for (let w = first; w <= last; w = addWeeks(w, 1)) {
      if (covered(w)) weekStarts.push(w); else uncoveredWeeks++;
    }
  }
  // A week with plays is always kept: its plays are observed. When no
  // source is confirmed to cover it, it is listed as UNCONFIRMED, so an
  // artist with no plays there reads as unknown, not as silence
  // (insights.js weekCoverage). Weeks left out are unknown for everyone.
  const listed = new Set(weekStarts);
  const unconfirmedWeekStarts = [];
  for (const a of Object.values(artists)) for (const w of Object.keys(a.weeks)) {
    if (!listed.has(w)) { listed.add(w); weekStarts.push(w); unconfirmedWeekStarts.push(w); uncoveredWeeks = Math.max(0, uncoveredWeeks - 1); }
  }
  weekStarts.sort();
  unconfirmedWeekStarts.sort();

  return {
    timeseries: {
      $schema: "Listening Mirror Timeseries v1 (LDE view)",
      meta: {
        source: "lde", lastUpdated: computedAt, weekStarts, backfillComplete: true,
        weekBasis: pages[0].week_basis || null, artistsComplete: true, uncoveredWeeks, unconfirmedWeekStarts,
      },
      artists: Object.fromEntries(Object.entries(artists).map(([k, a]) => [k, { name: a.name, weeks: a.weeks }])),
    },
    info: { artists: total, pairs, weeks: weekStarts.length, uncoveredWeeks, unconfirmedWeeks: unconfirmedWeekStarts.length, multiSourceWeeks },
  };
}
