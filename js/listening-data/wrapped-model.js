// wrapped-model.js — LDE.7: turns one year's Wrapped document (LDE.5),
// the coverage report and the list of years into a sequence of stories.
// Pure: no I/O, no DOM, no clock of its own (`today` is passed in).
//
// Honesty rules, all deliberate and tested (scripts/lde-wrapped.test.mjs):
//   * a year still in progress says "so far" and the day it runs through;
//   * a year the vault covers only in part says which months it has, and
//     never calls itself "your year in music";
//   * a year recorded only by the Companion (the phone, recently) is framed
//     as what the phone heard since it started, never as the owner's
//     complete musical history; discoveries are not claimed for it;
//   * listening time is measured time only: "at least" when some plays have
//     no measured duration, and no time at all when none was measured
//     (never zero, never estimated);
//   * months where more than one source counted plays are flagged: until
//     reconciliation a play may count once per source;
//   * discoveries are "new on record" (first counted play in the vault),
//     and not claimed for the first year on record.

export const TOP_N = 5;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_SHORT = MONTHS.map((m) => m.slice(0, 3));
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export const SOURCE_NAME = Object.freeze({
  spotify_extended: "Spotify history",
  lastfm_export: "Last.fm",
  companion: "Companion",
  manual: "Manual",
});

const NUMBER = new Intl.NumberFormat("en-GB");
export const fmt = (n) => NUMBER.format(Math.round(Number(n) || 0));

/** "2026-12-10" in a time zone (falls back to UTC on a bad zone). */
export function localDate(ms, timeZone = "UTC") {
  const make = (tz) => {
    const p = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz }).formatToParts(ms);
    const v = (t) => p.find((x) => x.type === t).value;
    return `${v("year")}-${v("month")}-${v("day")}`;
  };
  try { return make(timeZone || "UTC"); } catch { return make("UTC"); }
}

const monthIndex = (ym) => Number(String(ym).slice(5, 7)) - 1;
const dayLabel = (d) => `${Number(d.slice(8, 10))} ${MONTHS[monthIndex(d)]}`;
const monthSpan = (a, b) => (a === b ? MONTHS[a] : `${MONTHS[a]}–${MONTHS[b]}`);

/**
 * Month by month, what the vault holds for `year`:
 *   recorded   at least one source's recorded range covers the month (and it is not one of its gap months)
 *   gap        inside a source's range, but no play from any source that month
 *   none       outside every source's range (before it started, after it stopped)
 *   future     after today, in the year still in progress
 */
export function yearCoverage(year, coverage, today) {
  const sources = coverage?.sources || {};
  const ty = Number(today.slice(0, 4));
  const tm = monthIndex(today.slice(0, 7));
  const months = [];
  for (let m = 0; m < 12; m++) {
    const ym = `${year}-${String(m + 1).padStart(2, "0")}`;
    if (year > ty || (year === ty && m > tm)) { months.push("future"); continue; }
    let inRange = false, played = false;
    for (const s of Object.values(sources)) {
      if (!s?.first_day || !s?.last_day) continue;
      if (ym < s.first_day.slice(0, 7) || ym > s.last_day.slice(0, 7)) continue;
      inRange = true;
      if (!(s.gap_months || []).includes(ym)) played = true;
    }
    months.push(played ? "recorded" : inRange ? "gap" : "none");
  }
  const recorded = months.flatMap((v, i) => (v === "recorded" ? [i] : []));
  const elapsed = months.filter((v) => v !== "future").length;
  const inProgress = year === ty;
  // Sources that played this year, and whether every one of them is the Companion.
  const yearSources = Object.entries(sources)
    .filter(([, s]) => s?.first_day && s?.last_day && s.first_day.slice(0, 4) <= String(year) && s.last_day.slice(0, 4) >= String(year))
    .map(([k]) => k);
  const firstDay = Object.values(sources).map((s) => s?.first_day).filter((d) => d && d.slice(0, 4) === String(year)).sort()[0] || null;
  return {
    months,
    recordedMonths: recorded.length,
    elapsedMonths: elapsed,
    firstMonth: recorded[0] ?? null,
    lastMonth: recorded.at(-1) ?? null,
    inProgress,
    throughDay: inProgress ? today : null,
    partial: recorded.length < elapsed,
    /** Months inside the recorded span with nothing on record (indexes). */
    innerGaps: recorded.length ? months.flatMap((v, i) => (i > recorded[0] && i < recorded.at(-1) && v !== "recorded" ? [i] : [])) : [],
    yearSources,
    firstDayThisYear: firstDay,
  };
}

/** Is everything in the vault from the Companion (the phone's recent recording)? */
export function companionOnlyVault(coverage) {
  const keys = Object.keys(coverage?.sources || {});
  return keys.length > 0 && keys.every((k) => k === "companion");
}

/** Measured listening time: hours, minutes and how much of it was measured at all. */
export function listeningTime(doc) {
  const ms = Number(doc?.listening_ms_measured) || 0;
  const share = doc?.duration_coverage?.share_measured;
  const measured = Number(doc?.duration_coverage?.listens_measured) || 0;
  if (ms <= 0 || measured === 0) return { known: false };
  const minutes = Math.floor(ms / 60_000);
  return {
    known: true,
    complete: share === 1 || share === "1" || Number(share) >= 1,
    share: share == null ? null : Number(share),
    hours: Math.floor(ms / 3_600_000),
    minutes,
    days: ms / 86_400_000,
  };
}

/** "11 pm", "noon" … for a local hour 0–23. */
export function hourLabel(h) {
  if (h === 0) return "midnight";
  if (h === 12) return "noon";
  return h < 12 ? `${h} am` : `${h - 12} pm`;
}

const top = (list) => (Array.isArray(list) ? list.slice(0, TOP_N) : []).map((x, i) => ({
  rank: i + 1, name: x.name || "Unknown", artist: x.artist || null, plays: Number(x.plays) || 0,
  firstDay: x.first_day || null, activeDays: Number(x.active_days) || 0, msMeasured: Number(x.listening_ms_measured) || 0,
}));

/**
 * The story deck for one year.
 * @param {{ year: number, doc: any, coverage: any, years: number[], today: string }} input
 */
export function buildWrapped({ year, doc, coverage, years = [], today }) {
  if (!doc) return { year, available: false, stories: [] };
  const cov = yearCoverage(year, coverage, today);
  const companionOnly = companionOnlyVault(coverage) || (cov.yearSources.length > 0 && cov.yearSources.every((s) => s === "companion"));
  const time = listeningTime(doc);
  const overlap = Array.isArray(doc.months_with_multiple_sources) ? doc.months_with_multiple_sources : [];
  const firstOnRecord = !!doc.first_year_of_data;

  // ---- framing: what this Wrapped is, in one honest sentence -----------
  let mode = "full";
  if (companionOnly) mode = "companion";
  else if (cov.inProgress) mode = "in_progress";
  else if (cov.partial) mode = "partial";

  const recordedSpan = cov.firstMonth == null ? null : monthSpan(cov.firstMonth, cov.lastMonth);
  const since = companionOnly && cov.firstDayThisYear ? dayLabel(cov.firstDayThisYear) : null;
  const framing = {
    mode,
    kicker: mode === "companion" ? "Recorded on your phone" : mode === "in_progress" ? "So far" : mode === "partial" ? "As recorded" : "Listening Mirror Wrapped",
    title: mode === "companion" ? `${year}, as your phone heard it` : mode === "in_progress" ? `${year} so far` : mode === "partial" ? `${year}, as recorded` : `Your ${year} in music`,
    subtitle: [
      mode === "companion"
        ? `Companion has recorded your plays${since ? ` since ${since}` : ""}. This is not your complete listening history.`
        : null,
      cov.inProgress && cov.throughDay ? `Through ${dayLabel(cov.throughDay)}.` : null,
      mode !== "companion" && cov.partial && recordedSpan
        ? `Your vault holds ${recordedSpan}${gapPhrase(cov.innerGaps)}. Missing months are unknown, not silent.`
        : null,
    ].filter(Boolean).join(" "),
    scope: mode === "full" ? "this year" : "on record",
  };

  const scopeWord = mode === "full" ? "" : " on record";
  const stories = [];

  stories.push({ id: "intro", year, framing, months: cov.months });

  // ---- time ------------------------------------------------------------
  if (time.known) {
    const big = time.hours >= 2 ? { value: time.hours, unit: "hours" } : { value: time.minutes, unit: "minutes" };
    stories.push({
      id: "time", year,
      value: big.value, unit: big.unit,
      lead: time.complete ? "You spent" : "You spent at least",
      line: time.complete
        ? `listening${scopeWord}. That's ${Math.floor(time.days) >= 1 ? `more than ${fmt(Math.floor(time.days))} full day${Math.floor(time.days) === 1 ? "" : "s"}` : "a good start"}.`
        : Math.floor(time.days) >= 1
          ? `listening${scopeWord}. That's more than ${fmt(Math.floor(time.days))} full day${Math.floor(time.days) === 1 ? "" : "s"}.`
          : `of listening on record${scopeWord}.`,
      note: time.complete ? null
        : `Measured for ${Math.round((time.share ?? 0) * 100)}% of your plays. The rest have no duration on record, and none is guessed.`,
    });
  }

  // ---- plays and days ---------------------------------------------------
  stories.push({
    id: "plays", year,
    plays: Number(doc.plays) || 0,
    activeDays: Number(doc.active_days) || 0,
    streak: Number(doc.longest_streak_days) || 0,
    timeUnknown: !time.known,
    note: [
      !time.known ? "Listening time wasn't measured for these plays, so it isn't shown." : null,
      overlap.length ? overlapNote(overlap) : null,
    ].filter(Boolean).join(" ") || null,
    scope: scopeWord,
  });

  // ---- top artist, then the top fives ----------------------------------
  const artists = top(doc.top_artists);
  const tracks = top(doc.top_tracks);
  const albums = top(doc.top_albums);
  if (artists.length) {
    const a = artists[0];
    stories.push({
      id: "top-artist", year, artist: a,
      line: `${fmt(a.plays)} plays${scopeWord}${a.activeDays > 1 ? `, across ${fmt(a.activeDays)} days` : ""}.`,
      share: doc.plays ? Math.round((a.plays / doc.plays) * 100) : null,
      scope: framing.scope,
    });
    stories.push({ id: "top-artists", year, title: "Your top artists", items: artists });
  }
  if (tracks.length) stories.push({ id: "top-tracks", year, title: "Your top songs", items: tracks });
  if (albums.length) stories.push({ id: "top-albums", year, title: "Your top albums", items: albums });

  // ---- discoveries -----------------------------------------------------
  const newArtists = Number(doc.new_artists) || 0;
  if (!companionOnly && !firstOnRecord && newArtists > 0) {
    stories.push({
      id: "discoveries", year,
      count: newArtists, tracks: Number(doc.new_tracks) || 0,
      items: top(doc.top_new_artists),
      note: "New on record: the first play of each artist in your vault.",
    });
  } else if (!companionOnly && firstOnRecord) {
    stories.push({
      id: "first-year", year,
      artists: Number(doc.new_artists) || 0, tracks: Number(doc.new_tracks) || 0,
      line: `${year} is where your listening history on record begins, so every artist here is new to it.`,
    });
  }

  // ---- rhythm ----------------------------------------------------------
  if (Number.isInteger(doc.peak_hour) || Number.isInteger(doc.peak_weekday)) {
    stories.push({
      id: "rhythm", year,
      hour: Number.isInteger(doc.peak_hour) ? doc.peak_hour : null,
      hourLabel: Number.isInteger(doc.peak_hour) ? hourLabel(doc.peak_hour) : null,
      weekday: Number.isInteger(doc.peak_weekday) ? WEEKDAYS[doc.peak_weekday - 1] : null,
    });
  }

  // ---- moments ----------------------------------------------------------
  if (doc.top_month?.month) {
    const m = monthIndex(doc.top_month.month);
    stories.push({
      id: "moments", year,
      month: MONTHS[m], monthShort: MONTHS_SHORT[m], monthPlays: Number(doc.top_month.plays) || 0,
      streak: Number(doc.longest_streak_days) || 0,
      activeDays: Number(doc.active_days) || 0,
      monthOnly: cov.recordedMonths <= 1,
    });
  }

  // ---- how it was made (always) ----------------------------------------
  const sources = Object.entries(doc.sources || {}).map(([k, v]) => ({ key: k, name: SOURCE_NAME[k] || k, plays: Number(v) || 0 }))
    .sort((a, b) => b.plays - a.plays);
  stories.push({
    id: "method", year, months: cov.months, sources,
    lines: [
      mode === "companion" ? "Only the Companion recorded plays here. Your earlier listening isn't in the vault yet." : null,
      cov.partial && mode !== "companion" ? `Months without a mark aren't on record, so they count as unknown, not as silence.` : null,
      time.known && !time.complete ? `Listening time is measured for ${Math.round((time.share ?? 0) * 100)}% of plays; the rest have no duration on record.` : null,
      !time.known ? "No listening time was measured for these plays." : null,
      overlap.length ? overlapNote(overlap) : "Each play comes from one source; nothing here needed reconciling.",
      Number(doc.qualification?.indeterminate) > 0
        ? `${fmt(doc.qualification.indeterminate)} plays were too short to judge and aren't counted.` : null,
    ].filter(Boolean),
  });

  stories.push({ id: "outro", year, framing, years: [...years].sort((a, b) => b - a) });
  return { year, available: true, framing, stories };
}

function gapPhrase(gaps) {
  if (!gaps.length) return "";
  if (gaps.length <= 2) return `, except ${gaps.map((i) => MONTHS[i]).join(" and ")}`;
  return `, with ${gaps.length} months missing`;
}

function overlapNote(overlap) {
  const n = overlap.length;
  return `In ${n} month${n === 1 ? "" : "s"} more than one source recorded plays. They aren't reconciled yet, so a play there may be counted twice.`;
}

/** Year chips for the entry screen: newest first, the current one marked "so far". */
export function yearChips(years, today) {
  const ty = Number(today.slice(0, 4));
  return [...years].sort((a, b) => b - a).map((y) => ({ year: y, inProgress: y === ty }));
}

/** Deterministic, private "aura" for a name (no image request): two hues and initials. */
export function aura(name) {
  let h = 2166136261;
  for (const ch of String(name || "?")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const hue = h % 360;
  const hue2 = (hue + 35 + ((h >>> 9) % 70)) % 360;
  const angle = (h >>> 3) % 360;
  const words = String(name || "?").replace(/[^\p{L}\p{N}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  const initials = ((words[0]?.[0] || "?") + (words.length > 1 ? words.at(-1)[0] : "")).toUpperCase();
  return { hue, hue2, angle, initials };
}
