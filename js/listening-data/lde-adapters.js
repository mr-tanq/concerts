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
//   * measured listening time is never estimated. An optional, separately
//     labeled partial estimate uses exact-recording evidence from the same
//     projection; it never changes measured totals or play rankings;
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

/** Validate the optional owner-only aggregate from the same projection.
 * Never add estimates to measured data or infer unmeasured plays from nulls. */
export function durationEstimate(meta, row) {
  const e = meta?.duration_estimate;
  const unknown = num(row?.listens_unmeasured);
  const knownMs = num(row?.listening_ms_measured);
  const count = e?.estimated_plays, extraMs = e?.estimated_additional_ms;
  if (meta?.versions?.qualifier !== "q2-spotify30" || e?.method !== "exact-recording-mean-v1"
      || !Number.isSafeInteger(unknown) || unknown < 0
      || !Number.isSafeInteger(knownMs) || knownMs < 0
      || !Number.isSafeInteger(count) || count <= 0 || count > unknown
      || !Number.isSafeInteger(extraMs) || extraMs <= 0
      || !Number.isSafeInteger(knownMs + extraMs)) return null;
  return { estimatedAdditionalMs: extraMs, estimatedPlays: count,
    stillUnknown: unknown - count, estimatedIncludingMeasuredMs: knownMs + extraMs };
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
  const estimate = durationEstimate(meta, row);
  if (estimate) notes.push(`A separate partial duration estimate uses the mean measured play time of identical recordings with three or more samples; ${estimate.stillUnknown} plays still have no duration.`);
  return {
    notes,
    crossSourceReconciled: meta?.cross_source_reconciled === true ? true : false,
    monthsWithMultipleSources: multi,
    duration: {
      shareMeasured: share,
      measuredMs: row ? num(row.listening_ms_measured) : null,
      measured: row ? num(row.listens_measured) : null,
      unmeasured: row ? num(row.listens_unmeasured) : null,
      estimate,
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
  const creations = (result) => Array.isArray(result?.my_creations) ? result.my_creations : [];
  // Artist charts are split by the server before truncation. Counts still
  // include the separately classified artists, even below the chart cutoff.
  const combinedInfo = (result) => {
    const info = indexInfo(result), own = creations(result);
    const ownCount = num(result?.creation_entities) ?? own.length;
    return { ...info, complete: info.complete && ownCount === own.length,
      indexed: info.indexed + own.length, entities: info.entities === null ? null : info.entities + ownCount,
      floor: ownCount > own.length ? null : info.floor };
  };
  return {
    $schema: "Listening Mirror Identity v1 (LDE view)",
    meta: {
      lastUpdated: r.meta?.computed_at || null,
      source: "lde",
      // One flag for both periods, as identity.js reads it: true only when
      // neither index is truncated. Otherwise an artist missing from an index
      // shows as "unavailable", never as 0 plays.
      artistCountsComplete: combinedInfo(r.topArtists).complete && combinedInfo(r.topArtistsMonth).complete,
      // Per index detail. topTracksByArtist comes from the all-time track
      // ranking: when it is truncated, an artist with no listed track may
      // still have plays, and an artist's list may be shorter than its own top 8.
      indexes: {
        artistsOverall: combinedInfo(r.topArtists),
        artistsMonth: combinedInfo(r.topArtistsMonth),
        tracks: indexInfo(r.topTracks),
      },
      artistTracksComplete: complete(r.topTracks),
      monthPeriod: r.monthKey,
      timezone: r.meta?.timezone || null,
    },
    profile: { totalScrobbles: row ? Number(row.plays) || 0 : 0, registeredAt: cov.firstDay ? `${cov.firstDay}T00:00:00.000Z` : null, url: null },
    // The measured total is never estimated; the optional estimate is separate.
    listening: {
      measuredMs: row ? num(row.listening_ms_measured) : null,
      shareMeasured: row ? num(row.share_measured) : null,
      unmeasuredPlays: row ? num(row.listens_unmeasured) : null,
      estimate: durationEstimate(r.meta, row),
    },
    topArtistsOverall: artists.slice(0, LIMITS.topArtists).map(toArtist),
    topArtistsMonth: month.slice(0, LIMITS.topArtistsMonth).map(toArtist),
    artistCounts: { overall: countsIndex([...artists, ...creations(r.topArtists)]), month: countsIndex([...month, ...creations(r.topArtistsMonth)]) },
    myCreations: {
      overall: creations(r.topArtists).map(toArtist),
      month: creations(r.topArtistsMonth).map(toArtist),
      measuredOverall: creations(r.measured?.rankings?.artistsOverall).map(x => ({ ...toArtist(x), measuredMs: Number(x.listening_ms_measured) || 0 })),
      measuredMonth: creations(r.measured?.rankings?.artistsMonth).map(x => ({ ...toArtist(x), measuredMs: Number(x.listening_ms_measured) || 0 })),
    },
    topTracksByArtist: tracksByArtist(r.topTracks?.items),
    topTracks: (r.topTracks?.items || []).slice(0, LIMITS.topTracks)
      .map((t) => ({ name: t.name, artist: t.artist, playcount: Number(t.plays) || 0, url: null })),
    topAlbums: (r.topAlbums?.items || []).slice(0, LIMITS.topAlbums)
      .map((a) => ({ name: a.name, artist: a.artist, playcount: Number(a.plays) || 0, url: null, image: null })),
    // Independent, server-ordered rankings. Zero/unknown time is not a
    // duration ranking entry, and it never changes the ordinary play views.
    measuredRankings: r.measured?.state === "complete"
      ? Object.fromEntries(Object.entries(r.measured.rankings).map(([key, result]) => [
        key, result.items.filter((x) => x.listening_ms_measured > 0).map((x) => ({
          ...toArtist(x), ...(x.artist ? { artist: x.artist } : {}),
          ...(key === "albums" ? { image: null } : {}), measuredMs: x.listening_ms_measured,
        })),
      ])) : null,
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
//   * an observed date range is NOT coverage. A week is CONFIRMED only when
//     its whole interval [Sunday 12:00 UTC, next Sunday 12:00 UTC) lies
//     inside periods the owner declared complete (the run's frozen
//     `coverage`: completeness "complete", basis "declared_by_owner").
//     "partial" and "unknown" periods, observed ranges, first/last days and
//     gap months confirm nothing, and a boundary week a period only partly
//     covers is not confirmed;
//   * a week in weekStarts with no entry for an artist is a confirmed 0 only
//     in a confirmed week. A week with observed plays but no confirmation is
//     listed in meta.unconfirmedWeekStarts (unknown for artists without
//     plays there); a week with neither is LEFT OUT (unknown for everyone).
//     The components (insights.js weekCoverage) never bridge an unknown week
//     and never read it as silence.

// pageLimit: artists per weekly page. The server caps it (2,000 from
// 20261218090000_lde_vault_read_paths; 500 before) and bounds every page by
// the same number of artist-weeks, so asking for more only saves round trips;
// an older server answers with 500-artist pages and the same series.
export const WEEKLY = Object.freeze({ pageLimit: 2000, maxPages: 60 });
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
 * The periods that can confirm silence: declared complete by the owner.
 * Returns the merged union as half-open millisecond intervals [lo, hi), and
 * counts of every declared period by completeness. A period without both
 * bounds, or with an unreadable bound, confirms nothing.
 */
export function completeCoverage(periods) {
  const counts = { complete: 0, partial: 0, unknown: 0, other: 0 };
  const spans = [];
  for (const p of Array.isArray(periods) ? periods : []) {
    const kind = ["complete", "partial", "unknown"].includes(p?.completeness) ? p.completeness : "other";
    counts[kind]++;
    if (kind !== "complete" || p.basis !== "declared_by_owner") continue;
    const from = Date.parse(p.from), to = Date.parse(p.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    // Closed bounds by default (the vault stores '[]' ranges).
    const lo = p.from_inclusive === false ? from + 1 : from;
    const hi = p.to_inclusive === false ? to : to + 1;
    if (hi > lo) spans.push([lo, hi]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [lo, hi] of spans) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi); else merged.push([lo, hi]);
  }
  return { spans: merged, counts };
}

/** A legacy week is confirmed when [Sunday 12:00 UTC, +7 days) lies inside one merged complete span. */
function confirmedBy(spans) {
  return (week) => {
    const s = Date.parse(`${week}T12:00:00Z`), e = s + WEEK_MS;
    return spans.some(([lo, hi]) => lo <= s && e <= hi);
  };
}

// The names of the bits set in a week's source mask (bit i = source_bits[i]).
function sourceNames(bits, mask) {
  if (!Array.isArray(bits) || !mask) return [];
  return bits.filter((name, i) => typeof name === "string" && (mask & (1 << i)));
}

/**
 * The complete periods declared by the owner, merged PER SOURCE, as ISO
 * instants: lets a reader check that two windows are covered by one and
 * the same source (Master Spec §5, the Echo).
 */
function sourceSpans(periods) {
  const bySource = new Map();
  for (const p of Array.isArray(periods) ? periods : []) {
    if (typeof p?.source !== "string") continue;
    if (!bySource.has(p.source)) bySource.set(p.source, []);
    bySource.get(p.source).push(p);
  }
  const out = [];
  for (const [source, list] of [...bySource.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    for (const [lo, hi] of completeCoverage(list).spans) out.push({ source, from: new Date(lo).toISOString(), to: new Date(hi).toISOString() });
  }
  return out;
}

/**
 * Build the timeseries view from every page of the weekly series.
 * Confirmed coverage comes only from the pages' own `coverage` (the run's
 * declared periods), never from the coverage report's observed ranges.
 * @returns {{ timeseries: object, info: { artists: number, pairs: number, weeks: number, confirmedWeeks: number, uncoveredWeeks: number, unconfirmedWeeks: number, declaredCoverage: object, multiSourceWeeks: number } }}
 * @throws {WeeklySeriesError} not_projected | incomplete | inconsistent
 */
export function weeklyToTimeseries(pages, { computedAt = null } = {}) {
  if (!pages?.length) throw new WeeklySeriesError("incomplete");
  if (pages.some((p) => p?.available === false)) throw new WeeklySeriesError("not_projected");
  const total = pages[0].entities;
  if (!Number.isInteger(total)) throw new WeeklySeriesError("incomplete");
  const ranks = pages.flatMap((p) => (p.artists || []).map((a) => a.rank));
  if (ranks.length !== total || ranks.some((r, i) => r !== i + 1) || pages.at(-1).next_cursor !== null
      || pages.some((p) => p.entities !== total)) throw new WeeklySeriesError("incomplete");

  const artists = {};
  // Dates depend on the page's actual calendar anchor and week index, not
  // the artist. Reuse them only within this conversion (across all pages).
  const weeksByBase = new Map();
  let pairs = 0;
  let multiSourceWeeks = 0;
  for (const p of pages) {
    for (const a of p.artists) {
      const weeks = {};
      let sum = 0;
      // The source(s) of the artist's first week with plays, for "First
      // recorded week" (shown only in details, Master Spec §5).
      let firstWeek = null, firstMask = 0;
      for (const [wy, wk, plays, srcs] of a.weeks || []) {
        const base = p.week_years?.[String(wy)];
        if (!base || !Array.isArray(wk) || wk.length !== plays?.length) throw new WeeklySeriesError("inconsistent");
        let weekKeys = weeksByBase.get(base);
        if (!weekKeys) { weekKeys = new Map(); weeksByBase.set(base, weekKeys); }
        wk.forEach((i, j) => {
          const n = Number(plays[j]) || 0;
          let week = weekKeys.get(i);
          if (week === undefined) { week = addWeeks(base, i); weekKeys.set(i, week); }
          weeks[week] = n;
          sum += n; pairs++;
          const m = Number(srcs?.[j]) || 0;
          if (m & (m - 1)) multiSourceWeeks++;
          if (n > 0 && (firstWeek === null || week < firstWeek)) { firstWeek = week; firstMask = m; }
          else if (n > 0 && week === firstWeek) firstMask |= m;
        });
      }
      if (sum !== Number(a.plays)) throw new WeeklySeriesError("inconsistent");
      const key = normalizeArtistKey(a.name);
      if (!key) continue;
      const sources = sourceNames(p.source_bits, firstMask);
      const prev = artists[key];
      if (!prev) { artists[key] = { name: a.name, weeks, plays: sum, firstWeek, sources }; continue; }
      // Two vault artists with the same display key (as identity.js sums counts): add their weeks.
      for (const [w, n] of Object.entries(weeks)) prev.weeks[w] = (prev.weeks[w] || 0) + n;
      if (sum > prev.plays) prev.name = a.name;
      prev.plays += sum;
      if (firstWeek && (!prev.firstWeek || firstWeek < prev.firstWeek)) { prev.firstWeek = firstWeek; prev.sources = sources; }
      else if (firstWeek && firstWeek === prev.firstWeek) prev.sources = [...new Set([...prev.sources, ...sources])];
    }
  }

  const first = pages[0].first_week, last = pages[0].last_week;
  // Coverage is the run's own (frozen when it was projected), identical on
  // every page; a page that disagrees is a mixed read.
  const coverageText = JSON.stringify(pages[0].coverage ?? null);
  if (pages.some((p) => JSON.stringify(p.coverage ?? null) !== coverageText)) throw new WeeklySeriesError("inconsistent");
  const declared = completeCoverage(pages[0].coverage);
  const confirmed = confirmedBy(declared.spans);
  const weekStarts = [];
  let uncoveredWeeks = 0;
  if (first && last) {
    for (let w = first; w <= last; w = addWeeks(w, 1)) {
      if (confirmed(w)) weekStarts.push(w); else uncoveredWeeks++;
    }
  }
  const confirmedWeeks = weekStarts.length;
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
        confirmedWeeks, declaredCoverage: declared.counts, sourceSpans: sourceSpans(pages[0].coverage),
      },
      artists: Object.fromEntries(Object.entries(artists).map(([k, a]) => [k, { name: a.name, weeks: a.weeks, ...(a.sources.length ? { firstSources: a.sources } : {}) }])),
    },
    info: { artists: total, pairs, weeks: weekStarts.length, confirmedWeeks, uncoveredWeeks, unconfirmedWeeks: unconfirmedWeekStarts.length,
      declaredCoverage: declared.counts, multiSourceWeeks },
  };
}
