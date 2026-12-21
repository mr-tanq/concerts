// setlist-lived.js — The Setlist You Lived (Master Spec §9.3).
//
// The setlist of your night, each song marked by what your listening
// history says about it — only when the match is certain:
//   ●  "You'd played it before"     plays of it before the night, any time
//   ○  "No earlier plays recorded"  none in the WHOLE history before the night
//                                   (and that history is complete), never just
//                                   a recent window
//   ↑  "Played more since"          only 4+ weeks after the night: more plays
//                                   in the N weeks after than in the N before, with complete coverage
// A title that only nearly matches gets no mark.
//
// The per-song counts come from the read-only vault reading per artist and
// night (the deployed read RPC of Master Spec §8.6). Without it
// (signed out, or no answer) the setlist is shown without marks, and the
// page says so.
//
// Reading (one night; the vault answer plus history_complete, which the
// night page adds from historyCompleteBefore below):
//   { available: true, history_complete: boolean, weeks_after: number, truncated?: boolean,
//     tracks: [{ title, plays_before, plays_window_before, plays_after }] }

import { weekOfNight, oneSourceCovers } from "./echo.js";
import { artistKeys, sameArtist } from "./artist-identity.js";

/**
 * True when one source's declared complete period covers the whole listening
 * history before the night's week (from the first week of the timeseries),
 * the rule the Echo uses for "No earlier plays recorded".
 */
export function historyCompleteBefore(timeseries, nightDate) {
  const meta = timeseries?.meta || {};
  const weeks = Array.isArray(meta.weekStarts) ? meta.weekStarts : [];
  const night = weekOfNight(nightDate);
  if (!weeks.length || !night) return false;
  const first = weeks.reduce((a, b) => (b < a ? b : a));
  if (first >= night) return false;
  return oneSourceCovers(meta.sourceSpans, first, night);
}

export const LIVED = Object.freeze({ moreSinceMinWeeks: 4, moreSinceMinPlays: 3 });

/** Song title key: case, accents, punctuation, "live", "remaster", brackets removed. */
export function titleKey(title) {
  let s = String(title ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
  s = s.replace(/\s*[([{][^)\]}]*[)\]}]/g, " ");                       // (Live), [Remastered 2011], {Demo}
  s = s.replace(/\s+-\s+(live|remaster(ed)?|single|radio|album|mono|stereo|demo|edit|version|acoustic)\b.*$/g, " ");
  s = s.replace(/\b(remaster(ed)?( \d{4})?|\d{4} remaster(ed)?)\b/g, " ");
  s = s.replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
  return s;
}

/** Certain match: equal title keys. Near: one key contains the other as whole words (no mark). */
function matchState(songKey, trackKey) {
  if (!songKey || !trackKey) return "none";
  if (songKey === trackKey) return "exact";
  const a = ` ${songKey} `, b = ` ${trackKey} `;
  return a.includes(b) || b.includes(a) ? "near" : "none";
}

/** Complete equal windows, excluding the concert week. Never infer coverage
 * from the mere presence of plays. */
export function historyCompleteAround(timeseries, nightDate, n) {
  const meta = timeseries?.meta || {};
  const night = weekOfNight(nightDate);
  if (!night || !Number.isInteger(n) || n < 1 || n > 8) return false;
  const add = (offset) => new Date(Date.parse(night + "T00:00:00Z") + offset * 604800000).toISOString().slice(0, 10);
  const known = new Set(meta.weekStarts || []);
  const unconfirmed = new Set(meta.unconfirmedWeekStarts || []);
  for (let i = -n; i <= n; i++) {
    if (i !== 0 && (!known.has(add(i)) || unconfirmed.has(add(i)))) return false;
  }
  return oneSourceCovers(meta.sourceSpans, add(-n), add(n + 1));
}

/** A cover must be expressly credited by the confirmed setlist, not inferred
 * from a similar title, the tour reference, or the user's listening. */
export function livedSongCredits(result) {
  return (result.sets || []).flatMap(set => (set.songs || []).map((song, i) => {
    // The owner's edit keeps the credits that came with the songs it kept.
    const cover = (result.matchType === "exact" || result.matchType === "manual") && result.coverMetadataVersion === 1
      && Array.isArray(set.coverArtists) && set.coverArtists.length === set.songs.length
      ? set.coverArtists[i] : null;
    const original = typeof cover === "string" && !!cover.trim() && !sameArtist(cover, result.artist);
    return { song, artist: original ? cover.trim() : result.artist, original };
  }).filter(row => !!row.song));
}

const readingOK = r => r?.available === true && Array.isArray(r.tracks) && r.artists_matched !== 0;
const weeksOf = r => Number.isInteger(r?.weeks_after) && r.weeks_after >= 0 && r.weeks_after <= 8 ? r.weeks_after : 0;
const sumCount = (tracks, key) => {
  const values = tracks.map(t => t[key]);
  return values.every(v => Number.isSafeInteger(v) && v >= 0) ? values.reduce((a,b) => a+b, 0) : null;
};

function markOne(song, reading) {
  const weeksAfter = weeksOf(reading);
  const empty = { song, mark: null, moreSince: false, moreRecorded: false, comparisonKnown: false,
    before: null, windowBefore: null, after: null, weeksAfter };
  if (!readingOK(reading) || !titleKey(song)) return empty;
  const tracks = reading.tracks.map(t => ({ ...t, key: titleKey(t.title) }));
  const key = titleKey(song);
  const exact = tracks.filter(t => matchState(key, t.key) === "exact");
  if (tracks.some(t => matchState(key, t.key) === "near")) return empty;
  const full = reading.truncated !== true;
  const complete = full && reading.history_complete === true;
  const comparisonComplete = full && reading.comparison_complete === true;
  const before = sumCount(exact, "plays_before");
  const windowBefore = sumCount(exact, "plays_window_before");
  const after = sumCount(exact, "plays_after");
  const comparisonKnown = weeksAfter >= LIVED.moreSinceMinWeeks && comparisonComplete
    && windowBefore !== null && after !== null;
  const rising = weeksAfter >= LIVED.moreSinceMinWeeks && windowBefore !== null
    && after !== null && after >= LIVED.moreSinceMinPlays && after > windowBefore;
  // Positive counts are recorded evidence, not proof of complete coverage.
  // A missing/zero count becomes a true zero only with verified coverage.
  const observed = (n, known) => n > 0 || (n === 0 && known) ? n : null;
  return { ...empty,
    mark: before > 0 ? "before" : before === 0 && complete ? "none-before" : null,
    before: observed(before, complete),
    windowBefore: weeksAfter ? observed(windowBefore, comparisonComplete) : null,
    after: weeksAfter ? observed(after, comparisonComplete) : null,
    comparisonKnown, moreSince: rising && comparisonKnown,
    moreRecorded: rising && !comparisonKnown && full,
  };
}

/** Per-song readings are optional for explicitly credited original artists.
 * A missing one never falls back to a different artist's same-named track. */
export function livedMarks(songs, reading, rowReadings = null) {
  const readings = rowReadings || songs.map(() => reading);
  const rows = songs.map((song, i) => markOne(song, readings[i]));
  const available = [reading, ...readings].some(r => r?.available === true && Array.isArray(r.tracks));
  if (!available) return { available: false, rows, summary: null };
  const weeksAfter = Math.max(weeksOf(reading), ...rows.map(r => r.weeksAfter));
  return { available, rows, summary: {
    before: rows.filter(r => r.mark === "before").length,
    noneBefore: rows.filter(r => r.mark === "none-before").length,
    unknownBefore: rows.filter(r => r.mark === null).length,
    moreSince: rows.filter(r => r.moreSince).length,
    moreRecorded: rows.filter(r => r.moreRecorded).length,
    comparisonUnknown: rows.filter(r => !r.comparisonKnown).length,
    weeksAfter,
  } };
}

export function livedSummary(sum) {
  const parts = [];
  if (sum.before || !sum.unknownBefore) parts.push(`${sum.before} you'd played before`);
  if (sum.noneBefore || !sum.unknownBefore) parts.push(`${sum.noneBefore} with no earlier plays recorded`);
  if (sum.unknownBefore) parts.push(`${sum.unknownBefore} earlier histories unconfirmed`);
  if (sum.weeksAfter >= LIVED.moreSinceMinWeeks) {
    if (sum.moreSince || !sum.comparisonUnknown) parts.push(`${sum.moreSince} played more since`);
    if (sum.moreRecorded) parts.push(`${sum.moreRecorded} with more recorded plays since`);
    if (sum.comparisonUnknown) parts.push(`${sum.comparisonUnknown} comparisons unconfirmed`);
  }
  return parts.join(" · ");
}

export function livedCounts(row) {
  const count = v => v == null ? "—" : v;
  const prior = row.before == null ? "Earlier plays unconfirmed" : `${row.before} recorded before concert week`;
  return row.weeksAfter
    ? `${prior} · ${row.weeksAfter} wk before/after: ${count(row.windowBefore)} / ${count(row.after)}`
    : prior;
}

/** One owner-only reading per artist, with a bounded number of cover reads.
 * Do not mix counts from different active builds. */
export async function readLived(result, date, ts, tracksAround) {
  const credits = livedSongCredits(result);
  const read = async artist => {
    try {
      const reading = await tracksAround(artistKeys(artist), date);
      if (!reading?.available) return null;
      return { ...reading, history_complete: historyCompleteBefore(ts, date),
        comparison_complete: historyCompleteAround(ts, date, weeksOf(reading)) };
    } catch { return null; }
  };
  const primary = await read(result.artist);
  const byArtist = new Map();
  if (!primary?.available) return { reading: primary, rowReadings: credits.map(() => null) };
  for (const credit of credits) {
    if (!credit.original) continue;
    const key = artistKeys(credit.artist)[0];
    if (!key || byArtist.has(key) || byArtist.size >= 8) continue;
    const r = await read(credit.artist);
    const build = r?.meta?.active_build?.id;
    const primaryBuild = primary?.meta?.active_build?.id;
    // An unavailable or stale primary cannot establish a shared snapshot.
    byArtist.set(key, build != null && build === primaryBuild && weeksOf(r) === weeksOf(primary) ? r : null);
  }
  return { reading: primary, rowReadings: credits.map(c => c.original ? byArtist.get(artistKeys(c.artist)[0]) || null : primary) };
}

/** The setlist results of a night that the app already trusts (as renderSetlist in app.js). */
export function trustedSetlists(entry, concert, seenNames, keyOf) {
  if (!entry) return [];
  const seen = new Set(seenNames.map(keyOf));
  const results = entry.artists ? Object.values(entry.artists) : [entry];
  return results.filter((r) => r?.sets?.length && seen.has(keyOf(r.artist))
    && (!r.targetIdentity || r.targetIdentity === JSON.stringify([r.artist, concert.date, concert.venue, concert.city, concert.country])));
}
