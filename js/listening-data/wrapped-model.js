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

/** The experience's own name, so it is never mistaken for anyone else's year in review. */
export const BRAND = "The Year in Record";
export const TAGLINE = "Everything on record. Nothing guessed.";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_SHORT = MONTHS.map((m) => m.slice(0, 3));
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export const SOURCE_NAME = Object.freeze({
  spotify_extended: "Spotify history",
  lastfm_export: "Imported history",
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

/** Listening time is shown only when at least this share of plays has a measured duration. */
const TIME_MIN_SHARE = 0.5;

const top = (list) => (Array.isArray(list) ? list.slice(0, TOP_N) : []).map((x, i) => ({
  rank: i + 1, name: x.name || "Unknown", artist: x.artist || null, plays: Number(x.plays) || 0,
  firstDay: x.first_day || null, lastDay: x.last_day || null, activeDays: Number(x.active_days) || 0, msMeasured: Number(x.listening_ms_measured) || 0,
}));

/**
 * The story deck for one year ("The Year in Record").
 *
 * The order follows an emotional arc rather than a scoreboard: a short
 * threshold (intro), something recognisable (rhythm), presence before
 * volume (days with music, then measured time), what was new, the records
 * you stayed with, a countdown to the number one (the peak), loyalty after
 * the peak, the fullest month, a calm ending, and the liner notes last as a
 * quiet coda. Caveats that change a number stay on that number's story.
 * @param {{ year: number, doc: any, coverage: any, years: number[], today: string }} input
 */
export function buildWrapped({ year, doc, coverage, years = [], today }) {
  if (!doc) return { year, available: false, stories: [] };
  const cov = yearCoverage(year, coverage, today);
  const companionOnly = companionOnlyVault(coverage) || (cov.yearSources.length > 0 && cov.yearSources.every((s) => s === "companion"));
  const time = listeningTime(doc);
  const overlap = Array.isArray(doc.months_with_multiple_sources) ? doc.months_with_multiple_sources : [];
  const firstOnRecord = !!doc.first_year_of_data;

  // ---- framing: what this is, in one honest sentence -------------------
  let mode = "full";
  if (companionOnly) mode = "companion";
  else if (cov.inProgress) mode = "in_progress";
  else if (cov.partial) mode = "partial";

  const recordedSpan = cov.firstMonth == null ? null : monthSpan(cov.firstMonth, cov.lastMonth);
  const since = companionOnly && cov.firstDayThisYear ? dayLabel(cov.firstDayThisYear) : null;
  const framing = {
    mode,
    kicker: mode === "companion" ? "Recorded on your phone" : mode === "in_progress" ? "So far" : mode === "partial" ? "As recorded" : BRAND,
    title: mode === "companion" ? `${year}, as your phone heard it` : mode === "in_progress" ? `${year} so far` : mode === "partial" ? `${year}, as recorded` : `${year}, played back`,
    subtitle: [
      mode === "companion"
        ? `Companion has recorded your plays${since ? ` since ${since}` : ""}. This is not your complete listening history.`
        : null,
      cov.inProgress && cov.throughDay ? `Through ${dayLabel(cov.throughDay)}.` : null,
      mode !== "companion" && cov.partial && recordedSpan
        ? `Your vault holds ${recordedSpan}${gapPhrase(cov.innerGaps)}. Missing months are unknown, not silent.`
        : null,
      mode === "full" ? TAGLINE : null,
    ].filter(Boolean).join(" "),
    scope: mode === "full" ? "this year" : "on record",
  };

  const scopeWord = mode === "full" ? "" : " on record";
  const activeDays = Number(doc.active_days) || 0;
  const plays = Number(doc.plays) || 0;
  const streak = Number(doc.longest_streak_days) || 0;
  const stories = [];

  stories.push({ id: "intro", year, framing, months: cov.months });

  // ---- rhythm: low stakes, recognisable --------------------------------
  const hour = Number.isInteger(doc.peak_hour) ? doc.peak_hour : null;
  const weekday = Number.isInteger(doc.peak_weekday) ? WEEKDAYS[doc.peak_weekday - 1] : null;
  if (hour != null || weekday) {
    stories.push({
      id: "rhythm", year, hour, weekday,
      hourLabel: hour != null ? hourLabel(hour) : null,
      headline: hour != null ? `Most often, around ${hourLabel(hour)}.` : `${weekday}s, most of all.`,
      line: hour != null && weekday ? `${weekday}s most of all.` : null,
      plate: [weekday ? `${weekday}s` : null, hour != null ? `around ${String(hour).padStart(2, "0")}:00` : null].filter(Boolean),
    });
  }

  // ---- days with music: presence before volume -------------------------
  const yearDays = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
  stories.push({
    id: "plays", year,
    plays, activeDays, streak,
    // A share of the year only when the whole year is on record.
    daysOf: mode === "full" ? yearDays : null,
    headline: `Music on ${fmt(activeDays)} day${activeDays === 1 ? "" : "s"}${scopeWord}.`,
    facts: [`${fmt(plays)} plays${scopeWord}`, streak > 1 ? `longest run ${fmt(streak)} days in a row` : null].filter(Boolean),
    timeUnknown: !time.known,
    note: [
      !time.known ? "Listening time wasn't measured for these plays, so it isn't shown." : null,
      overlap.length ? overlapNote(overlap) : null,
    ].filter(Boolean).join(" ") || null,
    scope: scopeWord,
  });

  // ---- measured time (only when most plays were measured) -----------------
  // With only a few plays measured (e.g. imports without durations, the
  // Companion measuring since recently), "at least N hours" is a tiny floor
  // that grows every day: it reads as a total, so it isn't shown.
  const timeShown = time.known && (time.complete || (time.share ?? 0) >= TIME_MIN_SHARE);
  if (timeShown) {
    const big = time.hours >= 2 ? { value: time.hours, unit: "hours" } : { value: time.minutes, unit: "minutes" };
    const fullDays = Math.floor(time.days);
    stories.push({
      id: "time", year,
      value: big.value, unit: big.unit,
      lead: time.complete ? "You spent" : "You spent at least",
      line: `listening${scopeWord}${fullDays >= 1 ? `, more than ${fmt(fullDays)} full day${fullDays === 1 ? "" : "s"}` : ""}.`,
      measuredShare: time.complete ? 1 : Math.max(0, Math.min(1, time.share ?? 0)),
      note: time.complete ? null
        : `Measured for ${Math.round((time.share ?? 0) * 100)}% of your plays. The rest have no duration on record, and none is guessed.`,
    });
  }

  // ---- what was new ------------------------------------------------------
  const newArtists = Number(doc.new_artists) || 0;
  if (!companionOnly && !firstOnRecord && newArtists > 0) {
    stories.push({
      id: "discoveries", year,
      count: newArtists, tracks: Number(doc.new_tracks) || 0,
      headline: `${newArtists === 1 ? "artist" : "artists"}, new on record.`,
      line: `The vault met them for the first time this year${Number(doc.new_tracks) ? `, with ${fmt(doc.new_tracks)} new songs` : ""}.`,
      items: top(doc.top_new_artists),
      note: "New on record: the first play of each artist in your vault.",
    });
  } else if (!companionOnly && firstOnRecord) {
    stories.push({
      id: "first-year", year,
      artists: Number(doc.new_artists) || 0, tracks: Number(doc.new_tracks) || 0,
      headline: "This is where your record begins.",
      line: `${year} is where your listening history on record begins, so every artist here is new to it, and none is counted as a discovery.`,
    });
  }

  // ---- the records you stayed with ----------------------------------------
  const artists = top(doc.top_artists);
  const tracks = top(doc.top_tracks);
  const albums = top(doc.top_albums);
  if (albums.length) stories.push({ id: "top-albums", year, title: "Albums you stayed with", items: albums });
  if (tracks.length) stories.push({ id: "top-tracks", year, title: "The songs you returned to", items: tracks });

  // The repeat: the song with the most plays per day it was played (raw counts, never a ratio).
  const repeat = tracks.filter((t) => t.activeDays > 0 && t.plays / t.activeDays >= 3)
    .sort((x, y) => y.plays / y.activeDays - x.plays / x.activeDays || x.rank - y.rank)[0];
  if (repeat) {
    stories.push({
      id: "repeat", year, track: repeat,
      headline: "The one you couldn't leave alone.",
      line: `${fmt(repeat.plays)} plays on ${fmt(repeat.activeDays)} day${repeat.activeDays === 1 ? "" : "s"}.`,
    });
  }

  const ownPlays = (doc.my_creations || []).reduce((n, a) => n + (Number(a.plays) || 0), 0);
  if (ownPlays > 0) stories.push({ id: "my-creations", year, plays: ownPlays });

  // ---- the countdown and the peak ---------------------------------------------
  if (artists.length) {
    const a = artists[0];
    if (artists.length > 1) stories.push({ id: "top-artists", year, title: "Your five", line: "In order of plays, not of love.", items: artists });
    // The constant: the most present of the five, when it isn't the most played.
    const constant = artists.slice(1).filter((x) => x.activeDays > a.activeDays).sort((x, y) => y.activeDays - x.activeDays)[0] || null;
    stories.push({
      id: "top-artist", year, artist: a,
      line: `${fmt(a.plays)} plays${scopeWord}${a.activeDays > 1 ? `, on ${fmt(a.activeDays)}${!constant && activeDays ? ` of your ${fmt(activeDays)}` : ""} days${!constant && activeDays ? " with music" : ""}` : ""}.`,
      share: plays ? Math.round((a.plays / plays) * 100) : null,
      scope: framing.scope,
    });
    if (constant) {
      stories.push({
        id: "constant", year, artist: constant, activeDays,
        headline: "Not the most played. The most present.",
        line: `On ${fmt(constant.activeDays)} of your ${fmt(activeDays)} days with music${scopeWord}.`,
      });
    }
  }

  // ---- the fullest month ------------------------------------------------------
  if (doc.top_month?.month) {
    const m = monthIndex(doc.top_month.month);
    const monthOnly = cov.recordedMonths <= 1;
    stories.push({
      id: "moments", year,
      month: MONTHS[m], monthShort: MONTHS_SHORT[m], monthIndex: m, monthPlays: Number(doc.top_month.plays) || 0,
      months: cov.months,
      headline: monthOnly ? `${MONTHS[m]}, on record.` : `${MONTHS[m]} was fullest.`,
      line: `${fmt(doc.top_month.plays)} plays${monthOnly ? "" : `, more than any other month${scopeWord}`}.`,
      streak, activeDays, monthOnly,
    });
  }

  // ---- the end: calm, complete, no to-do -----------------------------------------
  const ending = {
    full: { headline: `That was ${year}.`, line: `${fmt(activeDays)} days with music, all of them on record.` },
    partial: { headline: `That was ${year}, as recorded.`, line: "The months that aren't on record stay unknown, not silent." },
    in_progress: { headline: `${year} isn't over.`, line: "Neither is the record." },
    companion: { headline: "A first chapter.", line: `Your phone has listened${since ? ` since ${since}` : ""}. The rest is yours to add.` },
  }[mode];
  stories.push({ id: "outro", year, framing, ...ending, ghost: artists[0]?.name || null, years: [...years].sort((a, b) => b - a) });

  // ---- liner notes: how it was made (always, last) ------------------------------------
  const sources = Object.entries(doc.sources || {}).map(([k, v]) => ({ key: k, name: SOURCE_NAME[k] || k, plays: Number(v) || 0 }))
    .sort((a, b) => b.plays - a.plays);
  stories.push({
    id: "method", year, months: cov.months, sources,
    headline: "How this was put together, and what it doesn't know.",
    years: [...years].sort((a, b) => b - a),
    lines: [
      mode === "companion" ? "Only the Companion recorded plays here. Your earlier listening isn't in the vault yet." : null,
      cov.partial && mode !== "companion" ? `Months without a mark aren't on record, so they count as unknown, not as silence.` : null,
      timeShown && !time.complete ? `Listening time is measured for ${Math.round((time.share ?? 0) * 100)}% of plays; the rest have no duration on record.` : null,
      time.known && !timeShown ? `Listening time is measured for only ${Math.max(1, Math.round((time.share ?? 0) * 100))}% of plays, too few for a total, so it isn't shown.` : null,
      !time.known ? "No listening time was measured for these plays." : null,
      overlap.length ? overlapNote(overlap) : "Each play comes from one source; nothing here needed reconciling.",
      Number(doc.qualification?.indeterminate) > 0
        ? `${fmt(doc.qualification.indeterminate)} plays were too short to judge and aren't counted.` : null,
    ].filter(Boolean),
  });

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

/** mulberry32: a small seeded generator, so a name always gets the same portrait. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STENCIL_SHAPES = ["circle", "triangle", "bar", "chevron", "half", "ring"];
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * A deterministic stencil "portrait" for a name, in a 100 × 100 box: a
 * halftone field, two or three cut shapes with stencil bridges, a tag of
 * initials and a few drips. Numbers only (rendered as SVG by the view); no
 * image, no request, and nothing that depicts a real person.
 */
export function stencil(name) {
  let h = 2166136261;
  for (const ch of String(name || "?")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const rnd = seeded(h);
  const cx = 28 + rnd() * 44, cy = 28 + rnd() * 44, R = 40 + rnd() * 24;
  const dots = [];
  for (let gy = 0; gy < 9; gy++) for (let gx = 0; gx < 9; gx++) {
    const x = 6 + gx * 11, y = 6 + gy * 11;
    const r = 3.4 * Math.max(0, 1 - Math.hypot(x - cx, y - cy) / R);
    if (r > 0.4) dots.push({ x, y, r: r1(r) });
  }
  const n = 2 + (rnd() < 0.5 ? 1 : 0);
  const shapes = [];
  for (let i = 0; i < n; i++) {
    const kind = STENCIL_SHAPES[Math.floor(rnd() * STENCIL_SHAPES.length)];
    const s = i === 0 ? 30 + rnd() * 14 : 14 + rnd() * 16;
    const rot = 15 * Math.floor(rnd() * 24);
    shapes.push({ kind, x: r1(26 + rnd() * 48), y: r1(24 + rnd() * 44), s: r1(s), rot, bridge: rot + (rnd() < 0.5 ? 0 : 90) });
  }
  const big = shapes[0];
  const drips = Array.from({ length: (h >>> 20) % 4 }, () => ({
    x: r1(big.x + (rnd() - 0.5) * big.s * 0.6), y: r1(Math.min(88, big.y + big.s * 0.42)),
    len: r1(8 + rnd() * 22), w: r1(1.2 + rnd()), 
  }));
  const tag = { x: rnd() < 0.5 ? 8 : 70, y: rnd() < 0.5 ? 14 : 94 };
  return { dots, shapes, drips, tag, initials: aura(name).initials };
}

const monthDay = (d) => (d ? `${MONTHS[monthIndex(d)]} ${d.slice(0, 4)}` : null);

/**
 * "All years, on record": one deck across every year the vault holds.
 * Exact figures only:
 *   rows      client.stats("year") rows: plays, active days, measured time per year
 *   top       client.top(kind, "all", 5) items for artist, track and album
 *   ones      { [year]: client.top("artist", year, 1).items[0] }: each year's number one
 * Totals are sums of per-year figures (a day belongs to one year, so days add
 * up). Measured time stays "at least" unless every play was measured. Years
 * the vault holds only in part are marked, never filled in.
 * @param {{ rows: any[], top: {artist?: any[], track?: any[], album?: any[]}, ones?: Record<string, any>, coverage: any, today: string, overlapMonths?: string[] }} input
 */
export function buildAllTime({ rows = [], top: tops = {}, ones = {}, coverage, today, overlapMonths = [] }) {
  const yrs = rows.filter((r) => /^\d{4}$/.test(String(r.period)) && Number(r.plays) > 0)
    .map((r) => ({ year: Number(r.period), plays: Number(r.plays) || 0, activeDays: Number(r.active_days) || 0,
      ms: Number(r.listening_ms_measured) || 0, measured: Number(r.listens_measured) || 0, unmeasured: Number(r.listens_unmeasured) || 0,
      double: !!r.possible_double_count }))
    .sort((a, b) => a.year - b.year);
  if (!yrs.length) return { year: "all", available: false, stories: [] };
  const companionOnly = companionOnlyVault(coverage);
  const ty = Number(today.slice(0, 4));
  const first = yrs[0].year, last = yrs.at(-1).year;
  const plays = yrs.reduce((n, y) => n + y.plays, 0);
  const days = yrs.reduce((n, y) => n + y.activeDays, 0);
  const ms = yrs.reduce((n, y) => n + y.ms, 0);
  const measured = yrs.reduce((n, y) => n + y.measured, 0);
  const unmeasured = yrs.reduce((n, y) => n + y.unmeasured, 0);
  const share = measured + unmeasured > 0 ? measured / (measured + unmeasured) : 0;
  const marks = yrs.map((y) => {
    const c = yearCoverage(y.year, coverage, today);
    return { ...y, partial: c.partial || c.inProgress, inProgress: c.inProgress };
  });
  const peak = [...marks].sort((a, b) => b.plays - a.plays || a.year - b.year)[0];
  const item = (x, i) => ({ rank: i + 1, name: x?.name || "Unknown", artist: x?.artist || null, plays: Number(x?.plays) || 0,
    activeDays: Number(x?.active_days) || 0, firstDay: x?.first_day || null, lastDay: x?.last_day || null });
  const artists = (tops.artist || []).slice(0, TOP_N).map(item);
  const tracks = (tops.track || []).slice(0, TOP_N).map(item);
  const albums = (tops.album || []).slice(0, TOP_N).map(item);
  const span = last - first + 1;
  const framing = {
    mode: companionOnly ? "companion" : "all",
    kicker: companionOnly ? "Recorded on your phone" : BRAND,
    title: companionOnly ? "Everything your phone has heard" : "Every year, on record",
    subtitle: [
      `${first === last ? first : `${first}–${last}`}: ${fmt(yrs.length)} year${yrs.length === 1 ? "" : "s"} in your vault.`,
      companionOnly ? "This is not your complete listening history." : null,
      marks.some((m) => m.partial && !m.inProgress) ? "Years the vault holds only in part are marked, not filled in." : null,
    ].filter(Boolean).join(" "),
    scope: "on record",
  };
  const stories = [{ id: "all-intro", year: "all", framing, first, last, span, count: yrs.length, bars: marks.map((m) => ({ year: m.year, plays: m.plays, partial: m.partial })) }];

  stories.push({
    id: "all-count", year: "all", plays, days,
    headline: `${fmt(plays)} plays on record.`,
    line: `On ${fmt(days)} days with music, across ${fmt(yrs.length)} year${yrs.length === 1 ? "" : "s"}.`,
    hours: ms > 0 && measured > 0 ? Math.floor(ms / 3_600_000) : null,
    hoursLead: share >= 1 ? "Measured listening:" : "At least",
    note: [
      ms > 0 && measured > 0 && share < 1 ? `Time is measured for ${Math.round(share * 100)}% of these plays. The rest have no duration on record, and none is guessed.` : null,
      !(ms > 0 && measured > 0) ? "No listening time was measured for these plays." : null,
      overlapMonths.length ? `In ${overlapMonths.length} month${overlapMonths.length === 1 ? "" : "s"} more than one source recorded plays; they aren't reconciled yet.` : null,
    ].filter(Boolean).join(" ") || null,
  });

  if (yrs.length > 1) {
    stories.push({
      id: "all-skyline", year: "all", bars: marks.map((m) => ({ year: m.year, plays: m.plays, partial: m.partial, inProgress: m.inProgress, peak: m.year === peak.year })),
      headline: `${peak.year} was the fullest.`,
      line: `${fmt(peak.plays)} plays${peak.partial ? ", even as only part of it is on record" : ""}.`,
    });
  }

  const oneList = marks.map((m) => ({ year: m.year, name: ones[m.year]?.name || null, partial: m.partial })).filter((x) => x.name);
  if (oneList.length > 1) {
    const counts = new Map();
    for (const o of oneList) counts.set(o.name, (counts.get(o.name) || 0) + 1);
    const [champ, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    stories.push({
      id: "all-ones", year: "all", items: oneList,
      headline: n > 1 ? `${champ} topped ${n} years.` : "A different number one, every year.",
      line: n > 1 ? "Your number one, year by year." : `${fmt(oneList.length)} years, ${fmt(oneList.length)} number ones.`,
      champ: n > 1 ? champ : null,
    });
  }

  if (artists.length) stories.push({ id: "all-artists", year: "all", title: "The artists of your record", line: "All years together, in order of plays.", items: artists });
  if (tracks.length) stories.push({ id: "all-tracks", year: "all", title: "The songs of your record", items: tracks });
  if (albums.length) stories.push({ id: "all-albums", year: "all", title: "The albums of your record", items: albums });

  // The longest companion: of the five, the widest span between first and last play on record.
  const longest = artists.filter((a) => a.firstDay && a.lastDay)
    .sort((a, b) => (Date.parse(b.lastDay) - Date.parse(b.firstDay)) - (Date.parse(a.lastDay) - Date.parse(a.firstDay)) || a.rank - b.rank)[0];
  if (longest && longest.firstDay.slice(0, 4) !== longest.lastDay.slice(0, 4)) {
    stories.push({
      id: "all-longest", year: "all", artist: longest,
      headline: "Still with you.",
      line: `From ${monthDay(longest.firstDay)} to ${monthDay(longest.lastDay)}: first and last play on record.`,
      from: Number(longest.firstDay.slice(0, 4)), to: Number(longest.lastDay.slice(0, 4)),
    });
  }

  stories.push({
    id: "all-outro", year: "all", framing,
    headline: last === ty ? "The record isn't finished." : "That's the record, so far.",
    line: `${fmt(span)} year${span === 1 ? "" : "s"} from the first play on record to the last.`,
  });

  const sources = Object.entries(coverage?.sources || {}).map(([k, s]) => ({ key: k, name: SOURCE_NAME[k] || k, from: s?.first_day || null, to: s?.last_day || null }))
    .sort((a, b) => String(a.from).localeCompare(String(b.from)));
  stories.push({
    id: "all-notes", year: "all", sources, marks: marks.map((m) => ({ year: m.year, partial: m.partial, inProgress: m.inProgress })),
    headline: "How this was put together, and what it doesn't know.",
    lines: [
      "Totals add up each year's figures; rankings are counted over every play on record.",
      companionOnly ? "Only the Companion recorded plays here. Your earlier listening isn't in the vault yet." : null,
      marks.some((m) => m.partial && !m.inProgress) ? "Years marked as partial are missing months; those months are unknown, not silent." : null,
      ms > 0 && measured > 0 && share < 1 ? `Listening time is measured for ${Math.round(share * 100)}% of plays; the rest have no duration on record.` : null,
      overlapMonths.length ? `In ${overlapMonths.length} month${overlapMonths.length === 1 ? "" : "s"} more than one source recorded plays. They aren't reconciled yet, so a play there may be counted twice.` : "Each play comes from one source; nothing here needed reconciling.",
    ].filter(Boolean),
  });
  return { year: "all", available: true, framing, stories };
}

// ---------------------------------------------------------------------
// Encore: the concert archive next to the listening record.
//
// Inputs are the owner's own concert diary (the site's archive) and the
// artist origins lookup, both passed in by the view. Rules:
//   * only concerts on or before `today` count ("nights out", not plans);
//   * who was seen follows the archive: the curated `seenArtists` when set,
//     otherwise everyone on the bill (the archive's own rule);
//   * an artist matches the listening record by name only (lowercase, no
//     accents, single spaces: the archive's artistKey) or an explicit
//     alias (ARTIST_ALIASES), never guessed;
//   * "after the show" compares exact plays in the calendar month before and
//     after the concert month, only when both months are on record;
//   * an artist without a known origin is counted as unknown, never placed.
// ---------------------------------------------------------------------

/**
 * Explicit aliases: one artist under two names in different sources, the
 * same list as js/identity.js artistKeys() (Last.fm knows Chilly Gonzales
 * as "Gonzales"). Explicit only: a loose match would join different bands.
 */
export const ARTIST_ALIASES = Object.freeze({ gonzales: "chilly gonzales" });

/** The archive's artist key (js/archive-stats.js artistKey()), with explicit aliases resolved. */
export function liveKey(name) {
  const k = String(name || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
  return ARTIST_ALIASES[k] || k;
}

function seenOf(c) {
  if (Array.isArray(c.seenArtists)) return c.seenArtists;
  if (Array.isArray(c.lineup) && c.lineup.length) return c.lineup;
  return [c.artist, ...(c.supportingArtists || [])].filter(Boolean);
}

let REGION = null;
function countryName(v) {
  const s = String(v || "").trim();
  if (!/^[A-Za-z]{2}$/.test(s)) return s || null;
  try { REGION ||= new Intl.DisplayNames(["en"], { type: "region" }); return REGION.of(s.toUpperCase()) || s.toUpperCase(); } catch { return s.toUpperCase(); }
}

const ymShift = (ym, d) => { const n = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1 + d; return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`; };

/** Past concerts, normalised: date, headline name, venue, city, country, festival, seen artists (deduplicated by key). */
export function nightsOut(concerts, today) {
  const out = [];
  for (const c of Array.isArray(concerts) ? concerts : []) {
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.date || "") || c.date > today) continue;
    const seen = new Map();
    for (const n of seenOf(c)) { const k = liveKey(n); if (k && !seen.has(k)) seen.set(k, String(n).trim().replace(/\s+/g, " ")); }
    out.push({
      id: c.id ?? null, date: c.date, festival: !!c.isFestival,
      name: String((c.isFestival && c.festivalName) || c.artist || [...seen.values()][0] || "").trim(),
      venue: String(c.venueFamily || c.venue || "").trim(), city: String(c.city || "").trim(),
      country: countryName(c.country), seen,
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

/** The months before and after each concert in `year`: the exact months whose plays "after the show" needs. */
export function liveMonths(concerts, year, today) {
  const ms = new Set();
  for (const n of nightsOut(concerts, today)) {
    if (n.date.slice(0, 4) !== String(year)) continue;
    const ym = n.date.slice(0, 7);
    ms.add(ymShift(ym, -1)); ms.add(ymShift(ym, 1));
  }
  return [...ms].filter((m) => m <= today.slice(0, 7)).sort();
}

function originStory(id, year, nights, origins) {
  const artists = new Map();
  for (const n of nights) for (const [k, name] of n.seen) if (!artists.has(k)) artists.set(k, name);
  const by = new Map();
  let unknown = 0;
  for (const k of artists.keys()) {
    const o = origins?.[k];
    const name = o?.countryName || (o?.country ? countryName(o.country) : null);
    if (!name) { unknown++; continue; }
    const e = by.get(name) || { name, code: /^[A-Z]{2}$/.test(o?.country || "") ? o.country : "", count: 0 };
    e.count++; by.set(name, e);
  }
  if (by.size < 2) return null;
  const items = [...by.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    id, year, title: "On stage, by country",
    headline: `Artists from ${by.size} countries.`,
    line: `Where the ${fmt(artists.size - unknown)} artists you saw with a known origin come from.`,
    items: items.slice(0, 6), more: Math.max(0, items.length - 6),
    note: unknown ? `${fmt(unknown)} ${unknown === 1 ? "artist has" : "artists have"} no known origin and ${unknown === 1 ? "isn't" : "aren't"} counted.` : null,
  };
}

/**
 * Encore stories for one year.
 *   played       Map liveKey -> { name, plays } for the year (client.top("artist", year, 500))
 *   playedFull   false when that list hit its limit (an unmatched artist may still have plays)
 *   monthPlays   { "YYYY-MM": Map liveKey -> plays } for liveMonths()
 *   recorded     (ym) => boolean: the month is on record in the vault
 *   overlap      months where more than one source counted plays
 */
export function buildLive({ year, concerts, origins = {}, played = new Map(), playedFull = true, monthPlays = {}, recorded = () => false, overlap = [], today,
  setlists = null, tracks = [], allTracks = [], planned = [] }) {
  const nights = nightsOut(concerts, today).filter((n) => n.date.slice(0, 4) === String(year));
  const current = String(year) === today.slice(0, 4);
  if (!nights.length) return current ? [nextStory("next-bill", year, planned, today)].filter(Boolean) : [];
  const stories = [];
  const artists = new Set(), cities = new Set(), countries = new Set();
  for (const n of nights) { for (const k of n.seen.keys()) artists.add(k); if (n.city) cities.add(n.city); if (n.country) countries.add(n.country); }
  const festivals = nights.filter((n) => n.festival).length;
  stories.push({
    id: "live", year, kicker: "Encore",
    headline: `${fmt(nights.length)} ${nights.length === 1 ? "night" : "nights"} out.`,
    line: "From your concert archive.",
    dates: nights.slice(0, 8).map((n) => ({ date: n.date, day: dayLabel(n.date), name: n.name, city: n.city, festival: n.festival })),
    more: Math.max(0, nights.length - 8),
    facts: [
      `${fmt(artists.size)} ${artists.size === 1 ? "artist" : "artists"} on stage`,
      festivals ? `${fmt(festivals)} ${festivals === 1 ? "festival" : "festivals"}` : null,
      `${fmt(cities.size)} ${cities.size === 1 ? "city" : "cities"}${countries.size > 1 ? ` in ${fmt(countries.size)} countries` : ""}`,
      (() => { const v = new Map(); for (const n of nights) if (n.venue) v.set(n.venue, (v.get(n.venue) || 0) + 1);
        const [name, k] = [...v.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] || [];
        return k > 1 ? `Most nights at ${name} (${k})` : null; })(),
    ].filter(Boolean),
  });

  // Seen live, played back.
  const firstSeen = new Map();
  for (const n of nights) for (const k of n.seen.keys()) if (!firstSeen.has(k)) firstSeen.set(k, n.date);
  const both = [...firstSeen.keys()].filter((k) => (played.get(k)?.plays || 0) > 0)
    .map((k) => ({ name: played.get(k).name, plays: played.get(k).plays, seen: dayLabel(firstSeen.get(k)) }))
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  if (both.length) {
    stories.push({
      id: "live-heard", year, title: "Seen live, played back",
      headline: both.length === 1 ? `You saw ${both[0].name} live, and played them ${fmt(both[0].plays)} times.`
        : `${fmt(both.length)} of the artists you saw are on your record this year.`,
      items: both.slice(0, 5),
      note: playedFull ? null : "Matched against your 500 most played artists this year.",
    });
  }

  // After the show: the biggest exact rise from the month before to the month after.
  let best = null;
  for (const n of nights) {
    const ym = n.date.slice(0, 7), before = ymShift(ym, -1), after = ymShift(ym, 1);
    if (!recorded(before) || !recorded(after) || !monthPlays[before] || !monthPlays[after]) continue;
    for (const [k, name] of n.seen) {
      const b = monthPlays[before].get(k) || 0, a = monthPlays[after].get(k) || 0;
      if (a < 5 || a <= b) continue;
      if (!best || a - b > best.after - best.before) best = { name: played.get(k)?.name || name, venue: n.venue, day: dayLabel(n.date), before: b, after: a, beforeMonth: MONTHS[monthIndex(before)], afterMonth: MONTHS[monthIndex(after)], months: [before, after] };
    }
  }
  if (best) {
    stories.push({
      id: "live-effect", year, title: "After the show",
      headline: "After the show.",
      name: best.name,
      line: `${best.name}${best.venue ? ` at ${best.venue}` : ""}, ${best.day}.`,
      before: { label: best.beforeMonth, plays: best.before }, after: { label: best.afterMonth, plays: best.after },
      note: best.months.some((m) => overlap.includes(m)) ? "In one of these months more than one source recorded plays; a play there may be counted twice." : null,
    });
  }

  const o = originStory("live-origins", year, nights, origins);
  if (o) stories.push(o);

  // The route, the songs on the night, and what is coming next.
  const route = routeStory(year, nights);
  if (route) stories.splice(1, 0, route);
  const at = stories.findIndex((x) => x.id === "live-effect");
  const songs = [waitedStory(year, nights, setlists, tracks), firstLiveStory(year, nights, setlists, allTracks, recorded)].filter(Boolean);
  const og = stories.findIndex((x) => x.id === "live-origins");
  stories.splice(at >= 0 ? at : og >= 0 ? og : stories.length, 0, ...songs);
  if (current) { const n = nextStory("next-bill", year, planned, today); if (n) stories.push(n); }
  return stories.filter(Boolean);
}

/**
 * Encore stories for all years: every night out in the archive, next to the
 * all-time record (`top`: client.top("artist", "all", 500) items).
 */
export function buildLiveAll({ concerts, origins = {}, top = [], today, planned = [] }) {
  const nights = nightsOut(concerts, today);
  if (!nights.length) return [];
  const stories = [];
  const count = new Map(), venues = new Map(), years = new Map(), cities = new Set(), countries = new Set();
  for (const n of nights) {
    for (const [k, name] of n.seen) { const e = count.get(k) || { name, n: 0 }; e.n++; count.set(k, e); }
    if (n.venue) { const v = venues.get(n.venue) || { name: n.venue, n: 0 }; v.n++; venues.set(n.venue, v); }
    const y = n.date.slice(0, 4); years.set(y, (years.get(y) || 0) + 1);
    if (n.city) cities.add(n.city); if (n.country) countries.add(n.country);
  }
  const first = nights[0];
  const most = [...count.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))[0];
  const venue = [...venues.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))[0];
  const busiest = [...years.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  stories.push({
    id: "all-live", year: "all", kicker: "Encore",
    headline: `${fmt(nights.length)} ${nights.length === 1 ? "night" : "nights"} out since ${first.date.slice(0, 4)}.`,
    first: { name: first.name, venue: first.venue, city: first.city, day: `${dayLabel(first.date)} ${first.date.slice(0, 4)}` },
    rows: [
      most && most.n > 1 ? { label: "Seen most", value: most.name, n: `${most.n} times` } : null,
      venue && venue.n > 1 ? { label: "Your room", value: venue.name, n: `${venue.n} nights` } : null,
      busiest && years.size > 1 ? { label: "Busiest year", value: busiest[0], n: `${busiest[1]} nights` } : null,
    ].filter(Boolean),
    facts: [`${fmt(count.size)} artists on stage`, `${fmt(cities.size)} ${cities.size === 1 ? "city" : "cities"} in ${fmt(countries.size)} ${countries.size === 1 ? "country" : "countries"}`],
  });

  const ten = top.slice(0, 10).filter((x) => x?.name);
  if (ten.length) {
    const items = ten.map((x) => ({ name: x.name, plays: x.plays, seen: count.get(liveKey(x.name))?.n || 0 }));
    const k = items.filter((x) => x.seen).length;
    if (k) {
      stories.push({
        id: "all-live-heard", year: "all", title: "Your record, live",
        headline: k === items.length ? `You've seen all of your top ${items.length} live.` : `You've seen ${k} of your top ${items.length} live.`,
        items,
      });
    }
  }
  const o = originStory("all-origins", "all", nights, origins);
  if (o) stories.push(o);
  const room = roomStory(nights);
  if (room) stories.splice(1, 0, room);
  const n = nextStory("all-next", "all", planned, today);
  if (n) stories.push(n);
  return stories;
}

/** Put encore stories in a deck, right before its ending. */
export function withEncore(deck, live) {
  if (!deck?.available || !live?.length) return deck;
  const at = deck.stories.findIndex((s) => s.id === "outro" || s.id === "all-outro");
  const note = "Nights out come from your concert archive (shows up to today). Artists are matched to your record by name only.";
  const stories = deck.stories.map((s) => ((s.id === "method" || s.id === "all-notes") && Array.isArray(s.lines) ? { ...s, lines: [...s.lines, note] } : s));
  stories.splice(at < 0 ? stories.length : at, 0, ...live);
  return { ...deck, stories };
}

// ---------------------------------------------------------------------
// Songs on the night (setlist.fm, exact matches only), the route, your
// room, and the shows planned next.
// ---------------------------------------------------------------------

/** A song title key: lowercase, no accents, no "(Live)" / " - Remastered" tails, punctuation as spaces. */
export function songKey(title) {
  return String(title || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s+-\s+.*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** The exact setlists of one concert: Map artist key -> { artist, songs }. Other match types (another night of the tour) are left out. */
function exactSets(setlists, id) {
  const entry = setlists instanceof Map ? setlists.get(id) : setlists?.[id];
  const out = new Map();
  for (const a of Object.values(entry?.artists || {})) {
    if (a?.matchType !== "exact" || !Array.isArray(a.sets)) continue;
    const songs = a.sets.flatMap((x) => (Array.isArray(x?.songs) ? x.songs : [])).filter((t) => typeof t === "string" && t.trim());
    if (songs.length) out.set(liveKey(a.artist), { artist: String(a.artist || ""), songs });
  }
  return out;
}

function trackIndex(items) {
  const m = new Map();
  for (const x of items || []) {
    if (!x?.name) continue;
    const k = `${liveKey(x.artist)}|${songKey(x.name)}`;
    const e = m.get(k);
    m.set(k, { name: e?.name || x.name, artist: e?.artist || x.artist, plays: (e?.plays || 0) + (Number(x.plays) || 0),
      first: [e?.first, x.first_day].filter(Boolean).sort()[0] || null });
  }
  return m;
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** "The song you waited for": the song from a night's setlist you played most that year. */
function waitedStory(year, nights, setlists, tracks) {
  if (!setlists) return null;
  const idx = trackIndex(tracks);
  let best = null;
  for (const n of nights) {
    for (const [ak, set] of exactSets(setlists, n.id)) {
      for (const song of set.songs) {
        const t = idx.get(`${ak}|${songKey(song)}`);
        if (t && t.plays >= 3 && (!best || t.plays > best.plays)) best = { night: n, set, song: t.name, artist: t.artist || set.artist, plays: t.plays, ak };
      }
    }
  }
  if (!best) return null;
  // Their most played song of yours that year, if it wasn't on the night.
  const on = new Set(best.set.songs.map(songKey));
  const missed = [...idx.values()].filter((t) => liveKey(t.artist) === best.ak && !on.has(songKey(t.name)) && t.plays >= 3)
    .sort((a, b) => b.plays - a.plays)[0];
  return {
    id: "live-waited", year, title: "The song you waited for",
    headline: "They played it.", song: best.song, artist: best.artist,
    line: `${best.artist} played it${best.night.venue ? ` at ${best.night.venue}` : ""}, ${dayLabel(best.night.date)}: one of ${best.set.songs.length} songs that night. You played it ${fmt(best.plays)} times this year.`,
    missed: missed && best.set.songs.length >= 8 ? `Not on the night: "${missed.name}", your most played of theirs (${fmt(missed.plays)}).` : null,
    note: "Setlist from setlist.fm, matched to that exact night.",
  };
}

/** "Heard it live first": a song from a night's setlist whose first play on record came after the show. */
function firstLiveStory(year, nights, setlists, allTracks, recorded) {
  if (!setlists) return null;
  const idx = trackIndex(allTracks);
  let best = null;
  for (const n of nights) {
    const ym = n.date.slice(0, 7);
    // Only when the vault was listening in the months before: otherwise "first" could be a gap.
    if (![ymShift(ym, -2), ymShift(ym, -1), ym].every((m) => recorded(m))) continue;
    for (const [ak, set] of exactSets(setlists, n.id)) {
      for (const song of set.songs) {
        const t = idx.get(`${ak}|${songKey(song)}`);
        if (!t?.first || t.plays < 5) continue;
        const after = daysBetween(n.date, t.first);
        if (after < 1 || after > 60) continue;
        if (!best || t.plays > best.plays) best = { night: n, song: t.name, artist: t.artist || set.artist, plays: t.plays, after };
      }
    }
  }
  if (!best) return null;
  return {
    id: "live-first", year, title: "From the stage",
    headline: "Heard it live first.", song: best.song, artist: best.artist,
    line: `${best.artist} played it${best.night.venue ? ` at ${best.night.venue}` : ""} on ${dayLabel(best.night.date)}. Your first play on record came ${best.after === 1 ? "the next day" : `${best.after} days later`}; ${fmt(best.plays)} plays since.`,
    note: "Setlist from setlist.fm, matched to that exact night.",
  };
}

/** The route: the year's cities in the order you went, not to scale. */
function routeStory(year, nights) {
  const stops = [];
  for (const n of nights) if (n.city && stops.at(-1)?.city !== n.city) stops.push({ city: n.city, day: dayLabel(n.date) });
  const cities = new Set(stops.map((x) => x.city));
  if (nights.length < 3 || cities.size < 2) return null;
  return {
    id: "live-route", year, title: "The route",
    headline: `${fmt(cities.size)} cities, in order.`,
    stops: stops.slice(0, 10), more: Math.max(0, stops.length - 10),
    line: "Every stop of the year, in the order you went. Not to scale.",
  };
}

/** Your room: the venue of most nights. */
function roomStory(nights) {
  const by = new Map();
  for (const n of nights) {
    if (!n.venue) continue;
    const e = by.get(n.venue) || { name: n.venue, city: n.city, nights: 0, first: n.date, last: n.date, artists: new Set(), years: new Set() };
    e.nights++; e.last = n.date; for (const k of n.seen.keys()) e.artists.add(k); e.years.add(n.date.slice(0, 4));
    by.set(n.venue, e);
  }
  const r = [...by.values()].sort((a, b) => b.nights - a.nights || a.name.localeCompare(b.name))[0];
  if (!r || r.nights < 2) return null;
  return {
    id: "all-room", year: "all", title: "Your room",
    name: r.name, city: r.city, nights: r.nights,
    headline: `${fmt(r.nights)} nights in one room.`,
    line: `From ${dayLabel(r.first)} ${r.first.slice(0, 4)} to ${dayLabel(r.last)} ${r.last.slice(0, 4)}: ${fmt(r.artists.size)} ${r.artists.size === 1 ? "artist" : "artists"} on its stage.`,
    years: [...r.years].sort(),
  };
}

/** Next on the bill: the shows you planned, after today. */
function nextStory(id, year, planned, today) {
  const ahead = (Array.isArray(planned) ? planned : [])
    .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c?.date || "") && c.date > today)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!ahead.length) return null;
  const yearOut = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
  const soon = ahead.filter((c) => c.date <= yearOut);
  const tickets = soon.filter((c) => c?.practical?.ticketBought === true).length;
  return {
    id, year, title: "Next on the bill",
    headline: soon.length ? `${fmt(soon.length)} ${soon.length === 1 ? "night" : "nights"} ahead.` : "Next on the bill.",
    items: ahead.slice(0, 4).map((c) => ({ date: c.date, day: `${dayLabel(c.date)} ${c.date.slice(0, 4)}`,
      name: String((c.isFestival && c.festivalName) || c.artist || "").trim(), city: String(c.city || "").trim(), ticket: c?.practical?.ticketBought === true })),
    line: soon.length ? `Planned for the next twelve months${tickets ? `, ${fmt(tickets)} with a ticket in hand` : ""}.` : null,
  };
}

// ---------------------------------------------------------------------
// Time and place: the year as a mixtape, its seasons, the most loyal
// artist, the year your music sounded like, and home and away.
//
// Rules, as everywhere in the deck:
//   * a month counts only when it is on record; a missing month is left
//     blank, never read as silence;
//   * a figure built from part of the record says which part ("at least",
//     "of the N songs whose release year was found", "of plays whose
//     artist's country is known");
//   * a story appears only when there is enough to say something true.
// ---------------------------------------------------------------------

/**
 * The year as a mixtape: each month's most played song, Side A (Jan–Jun)
 * and Side B (Jul–Dec).
 * @param {Array<{ recorded: boolean, track: any }>} months  12 entries, January first
 */
export function mixtapeStory(year, months) {
  const list = Array.from({ length: 12 }, (_, i) => {
    const m = months?.[i];
    const t = m?.recorded && m.track?.name ? m.track : null;
    return { month: MONTHS_SHORT[i], monthIndex: i, recorded: !!m?.recorded, name: t ? String(t.name) : null, artist: t?.artist ? String(t.artist) : null, plays: Number(t?.plays) || 0 };
  });
  const filled = list.filter((m) => m.name);
  if (filled.length < 4) return null;
  const peak = [...filled].sort((a, b) => b.plays - a.plays || a.monthIndex - b.monthIndex)[0];
  const songs = new Set(filled.map((m) => `${liveKey(m.artist)}|${songKey(m.name)}`)).size;
  const blank = list.filter((m) => !m.recorded).length;
  return {
    id: "mixtape", year, title: "The year as a mixtape",
    headline: songs === filled.length ? `${fmt(filled.length)} months, ${fmt(songs)} songs.` : `${fmt(filled.length)} months, ${fmt(songs)} ${songs === 1 ? "song" : "songs"}: some months agreed.`,
    sideA: list.slice(0, 6), sideB: list.slice(6),
    peak: { month: MONTHS[peak.monthIndex], name: peak.name, artist: peak.artist, plays: peak.plays },
    line: `Each month's most played song. Loudest: "${peak.name}" in ${MONTHS[peak.monthIndex]}, ${fmt(peak.plays)} plays.`,
    note: blank ? `${fmt(blank)} ${blank === 1 ? "month isn't" : "months aren't"} on record, so ${blank === 1 ? "its slot stays" : "their slots stay"} blank.` : null,
    sound: { artist: peak.artist, track: peak.name },
  };
}

const SEASONS = [["Winter", [0, 1, 11]], ["Spring", [2, 3, 4]], ["Summer", [5, 6, 7]], ["Autumn", [8, 9, 10]]];

/**
 * Seasons: whose year each season was. Winter is January, February and
 * December of the same year. A season needs two months on record.
 * @param {Array<{ recorded: boolean, items: any[] }>} months  12 entries: each month's artist ranking
 * @param {number} limit  the length of each ranking as asked: a full list may leave someone out
 */
export function seasonsStory(year, months, limit) {
  const seasons = [];
  for (const [name, idx] of SEASONS) {
    const on = idx.filter((i) => months?.[i]?.recorded);
    if (on.length < 2) continue;
    const sum = new Map();
    for (const i of on) {
      for (const x of months[i].items || []) {
        const k = liveKey(x?.name);
        if (!k) continue;
        const e = sum.get(k);
        sum.set(k, { name: e?.name || String(x.name), plays: (e?.plays || 0) + (Number(x.plays) || 0) });
      }
    }
    const lead = [...sum.entries()].sort((a, b) => b[1].plays - a[1].plays || a[0].localeCompare(b[0]))[0];
    if (!lead || lead[1].plays <= 0) continue;
    // Missing from a full month list: their plays there are unknown, so the count is a floor.
    const atLeast = on.some((i) => (months[i].items || []).length >= limit && !(months[i].items || []).some((x) => liveKey(x?.name) === lead[0]));
    seasons.push({ season: name, name: lead[1].name, plays: lead[1].plays, atLeast, months: on.length, partial: on.length < 3 });
  }
  if (seasons.length < 2) return null;
  const voices = new Set(seasons.map((s) => liveKey(s.name))).size;
  return {
    id: "seasons", year, title: "Seasons",
    headline: voices === 1 ? `One artist, ${seasons.length === 4 ? "all four seasons" : `${seasons.length} seasons`}.` : `${fmt(seasons.length)} seasons, ${fmt(voices)} ${voices === 1 ? "voice" : "voices"}.`,
    items: seasons,
    line: "The most played artist of each season.",
    note: [
      "Winter is January, February and December of this year.",
      seasons.some((s) => s.partial) ? "A season with a month off record counts the months on record." : null,
    ].filter(Boolean).join(" "),
  };
}

const SUNDAY0 = Date.UTC(1970, 0, 4);   // a Sunday: weeks are counted from here
const WEEK_MS = 7 * 86_400_000;
const weekDate = (n) => new Date(SUNDAY0 + n * WEEK_MS).toISOString().slice(0, 10);

/**
 * Week numbers (counted from a fixed Sunday) with plays, per artist, from
 * one page of the weekly artist series. `year` keeps only that week-year.
 */
export function artistWeeks(series, year = null) {
  const base = {};
  for (const [y, d] of Object.entries(series?.week_years || {})) {
    const t = Date.parse(`${d}T00:00:00Z`);
    if (Number.isFinite(t)) base[y] = Math.round((t - SUNDAY0) / WEEK_MS);
  }
  const out = [];
  for (const a of Array.isArray(series?.artists) ? series.artists : []) {
    const weeks = new Set();
    for (const w of Array.isArray(a?.weeks) ? a.weeks : []) {
      const [wy, wk, plays] = Array.isArray(w) ? w : [];
      if (year != null && Number(wy) !== Number(year)) continue;
      const b = base[String(wy)];
      if (b == null || !Array.isArray(wk)) continue;
      wk.forEach((i, j) => { if (Number.isInteger(i) && i >= 0 && (Array.isArray(plays) ? Number(plays[j]) > 0 : true)) weeks.add(b + i); });
    }
    if (weeks.size) out.push({ name: String(a.name || ""), rank: Number(a.rank) || 0, weeks: [...weeks].sort((x, y) => x - y) });
  }
  return { artists: out, base };
}

/** The longest run of consecutive weeks in a sorted list: { length, from, to } (week numbers). */
export function longestRun(weeks) {
  let best = { length: 0, from: null, to: null }, start = null, prev = null;
  for (const w of weeks) {
    if (prev == null || w !== prev + 1) start = w;
    prev = w;
    if (w - start + 1 > best.length) best = { length: w - start + 1, from: start, to: w };
  }
  return best;
}

/**
 * Most loyal: the longest run of consecutive weeks with at least one play,
 * among the artists the series page holds (the most played overall).
 * @param {"loyal"|"all-loyal"} id
 */
export function loyalStory(id, year, series, today) {
  if (!series?.available) return null;
  const { artists, base } = artistWeeks(series, year === "all" ? null : year);
  let best = null;
  for (const a of artists) {
    const r = longestRun(a.weeks);
    if (r.length && (!best || r.length > best.run.length || (r.length === best.run.length && a.rank < best.rank))) best = { ...a, run: r };
  }
  if (!best || best.run.length < 4) return null;
  const from = weekDate(best.run.from), to = weekDate(best.run.to);
  const withYear = (d) => `${dayLabel(d)}${year === "all" || d.slice(0, 4) !== String(year) ? ` ${d.slice(0, 4)}` : ""}`;
  // The year's weeks as a strip, the run marked (year decks only).
  let strip = null;
  if (year !== "all" && base[String(year)] != null) {
    const b = base[String(year)], end = base[String(Number(year) + 1)] ?? b + 52;
    const now = Math.floor((Date.parse(`${today}T12:00:00Z`) - SUNDAY0) / WEEK_MS);
    const have = new Set(best.weeks);
    strip = Array.from({ length: Math.max(0, end - b) }, (_, i) => b + i).map((w) =>
      (w > now ? "future" : w >= best.run.from && w <= best.run.to ? "run" : have.has(w) ? "on" : "off"));
  }
  const n = Array.isArray(series.artists) ? series.artists.length : 0;
  return {
    id, year, title: "Most loyal",
    name: best.name, weeks: best.run.length,
    headline: "Not one week missed.",
    line: `From the week of ${withYear(from)} to the week of ${withYear(to)}: at least one play every week.`,
    strip,
    note: `Weeks run Sunday to Sunday. Counted over your ${fmt(n)} most played ${n === 1 ? "artist" : "artists"} of all time; a week off record breaks a run.`,
  };
}

/**
 * Musical age: the year your music sounded like. A plays-weighted median of
 * the release years found for the year's most played songs.
 * @param {Array<{ name: string, artist: string, plays: number, released: number|null }>} songs
 * @param {number} asked  how many songs were looked up
 */
export function ageStory(year, songs, asked) {
  const dated = (Array.isArray(songs) ? songs : []).filter((s) => Number.isInteger(s?.released) && s.released >= 1900 && s.released <= Number(year) && Number(s.plays) > 0);
  if (dated.length < 5) return null;
  const total = dated.reduce((n, s) => n + Number(s.plays), 0);
  const byYear = [...dated].sort((a, b) => a.released - b.released);
  let acc = 0, median = byYear[0].released;
  for (const s of byYear) { acc += Number(s.plays); if (acc * 2 >= total) { median = s.released; break; } }
  const oldest = byYear[0];
  const fresh = dated.filter((s) => s.released === Number(year)).reduce((n, s) => n + Number(s.plays), 0);
  const age = Number(year) - median;
  // Decades, for the bars: share of these plays per decade.
  const dec = new Map();
  for (const s of dated) { const d = Math.floor(s.released / 10) * 10; dec.set(d, (dec.get(d) || 0) + Number(s.plays)); }
  return {
    id: "age", year, title: "Musical age",
    released: median, age,
    headline: age === 0 ? `${year} sounded like ${year}.` : `${year} sounded like ${median}.`,
    line: `Half of these plays went to music released in ${median} or earlier${age > 0 ? `, ${fmt(age)} ${age === 1 ? "year" : "years"} before` : ""}.${fresh ? ` ${Math.round((fresh / total) * 100)}% to songs from ${year}.` : ""}`,
    oldest: { name: oldest.name, artist: oldest.artist, released: oldest.released },
    decades: [...dec.entries()].sort((a, b) => a[0] - b[0]).map(([d, p]) => ({ decade: `${d}s`, share: Math.round((p / total) * 100) })),
    note: `Release years found for ${fmt(dated.length)} of your ${fmt(asked)} most played songs, from Apple Music and MusicBrainz: the earliest release listed, so a reissue can make a song look younger.`,
  };
}

/**
 * Home and away: the share of plays by the artists' country, among the
 * most played artists whose country is known.
 * @param {"home-world"|"all-home-world"} id
 * @param {Array<{ name: string, plays: number, country: string|null }>} artists
 * @param {string} home  ISO 3166 alpha-2
 */
export function homeStory(id, year, artists, home) {
  const h = String(home || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(h)) return null;
  const list = (Array.isArray(artists) ? artists : []).filter((a) => Number(a?.plays) > 0);
  const total = list.reduce((n, a) => n + Number(a.plays), 0);
  const known = list.filter((a) => /^[A-Z]{2}$/.test(a.country || ""));
  const knownPlays = known.reduce((n, a) => n + Number(a.plays), 0);
  if (list.length < 5 || !total || knownPlays / total < 0.6) return null;
  const by = new Map();
  for (const a of known) {
    const e = by.get(a.country) || { code: a.country, name: countryName(a.country), plays: 0, artists: 0, top: a.name };
    e.plays += Number(a.plays); e.artists++; by.set(a.country, e);
  }
  const homePlays = by.get(h)?.plays || 0;
  const pct = Math.round((homePlays / knownPlays) * 100);
  const away = [...by.values()].filter((c) => c.code !== h).sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  const homeName = countryName(h);
  return {
    id, year, title: "Home and away",
    home: { code: h, name: homeName, share: pct, top: by.get(h)?.top || null },
    headline: `${homeName} ${pct}%, the world ${100 - pct}%.`,
    items: away.slice(0, 5).map((c) => ({ code: c.code, name: c.name, share: Math.round((c.plays / knownPlays) * 100), top: c.top })),
    more: Math.max(0, away.length - 5),
    line: `Plays of your ${fmt(list.length)} most played artists${year === "all" ? "" : ` of ${year}`}, by the country each artist comes from.`,
    note: `Country known for ${fmt(known.length)} of ${fmt(list.length)} artists (${Math.round((knownPlays / total) * 100)}% of their plays), from your concert archive and MusicBrainz.`,
  };
}

/**
 * Place the time-and-place stories in a deck: after the fullest month (or,
 * for all years, after the long run), before the encore and the ending.
 */
export function withTime(deck, extra) {
  const add = (Array.isArray(extra) ? extra : []).filter(Boolean);
  if (!deck?.available || !add.length) return deck;
  const stories = [...deck.stories];
  const anchor = ["moments", "all-longest", "constant", "top-artist", "all-albums", "all-tracks", "all-artists"].map((id) => stories.findIndex((s) => s.id === id)).find((i) => i >= 0);
  const end = stories.findIndex((s) => s.id === "outro" || s.id === "all-outro");
  const at = anchor != null ? anchor + 1 : end < 0 ? stories.length : end;
  stories.splice(at, 0, ...add);
  return { ...deck, stories };
}
