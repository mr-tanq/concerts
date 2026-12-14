// setlist-lived.js — The Setlist You Lived (Master Spec §9.3).
//
// The setlist of your night, each song marked by what your listening
// history says about it — only when the match is certain:
//   ●  "You'd played it before"     plays of it before the night, any time
//   ○  "No earlier plays recorded"  none in the WHOLE history before the night
//                                   (and that history is complete), never just
//                                   a recent window
//   ↑  "Played more since"          only 4+ weeks after the night: more plays
//                                   in the N weeks after than in the N before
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

/**
 * @param {string[]} songs           the setlist, in order
 * @param {object|null} reading       the RPC reading above, or null
 * @returns {{ available: boolean, rows: {song, mark: "before"|"none-before"|null, moreSince: boolean}[], summary: object|null }}
 */
export function livedMarks(songs, reading) {
  const ok = reading?.available === true && Array.isArray(reading.tracks);
  if (!ok) return { available: false, rows: songs.map((song) => ({ song, mark: null, moreSince: false })), summary: null };
  const tracks = reading.tracks.map((t) => ({ ...t, key: titleKey(t.title) }));
  const weeksAfter = Number(reading.weeks_after) || 0;
  const complete = reading.history_complete === true && reading.truncated !== true;
  const rows = songs.map((song) => {
    const key = titleKey(song);
    const exact = tracks.filter((t) => matchState(key, t.key) === "exact");
    const near = tracks.some((t) => matchState(key, t.key) === "near");
    if (!exact.length) {
      // No recorded title equals it. "No earlier plays recorded" only when the
      // history before the night is complete and nothing nearly matches.
      // A truncated reading may have left the song out: no claim then.
      return { song, mark: !near && complete ? "none-before" : null, moreSince: false };
    }
    if (near) return { song, mark: null, moreSince: false };   // ambiguous: some other recording nearly matches
    const before = exact.reduce((s, t) => s + (Number(t.plays_before) || 0), 0);
    const windowBefore = exact.reduce((s, t) => s + (Number(t.plays_window_before) || 0), 0);
    const after = exact.reduce((s, t) => s + (Number(t.plays_after) || 0), 0);
    const mark = before > 0 ? "before" : reading.history_complete === true ? "none-before" : null;   // an exact match carries its own counts
    const moreSince = weeksAfter >= LIVED.moreSinceMinWeeks && after >= LIVED.moreSinceMinPlays && after > windowBefore;
    return { song, mark, moreSince };
  });
  return {
    available: true,
    rows,
    summary: {
      before: rows.filter((r) => r.mark === "before").length,
      noneBefore: rows.filter((r) => r.mark === "none-before").length,
      moreSince: rows.filter((r) => r.moreSince).length,
      weeksAfter,
    },
  };
}

/** The setlist results of a night that the app already trusts (as renderSetlist in app.js). */
export function trustedSetlists(entry, concert, seenNames, keyOf) {
  if (!entry) return [];
  const seen = new Set(seenNames.map(keyOf));
  const results = entry.artists ? Object.values(entry.artists) : [entry];
  return results.filter((r) => r?.sets?.length && seen.has(keyOf(r.artist))
    && (!r.targetIdentity || r.targetIdentity === JSON.stringify([r.artist, concert.date, concert.venue, concert.city, concert.country])));
}
