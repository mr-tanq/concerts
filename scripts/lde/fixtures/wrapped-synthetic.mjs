// SYNTHETIC Wrapped documents and coverage reports, in the exact shape of
// lde_wrapped and lde_coverage_report (LDE.5), for tests and the visual
// review screenshots of LDE.7. Every name is invented; nothing here comes
// from a real listening history.

const META = { build_id: 41, projection_run_id: 77, projection_hash: "a".repeat(64), timezone: "Europe/Amsterdam",
  cross_source_reconciled: false, needs_rebuild: false };

const item = (rank, name, plays, extra = {}) => ({
  rank, key: name.toLowerCase(), name, plays, qualified: plays, source_asserted: 0, indeterminate: 0, not_qualified: 0,
  listening_ms_measured: plays * 201_000, listens_measured: plays, active_days: Math.max(1, Math.round(plays / 4)),
  first_day: "2024-01-03", last_day: "2024-12-28", sources: ["spotify_extended"], ...extra,
});

const ARTISTS = ["Velvet Arcade", "Nadia Sol", "The Paper Lanterns", "Orrin Vale", "Moth & Meridian", "Kite Theory", "Lumen Drive", "Sable Coast", "Hollow Pines", "Juno Reyes"];
const TRACKS = [["Glass Harbour", "Velvet Arcade"], ["Slow Satellites", "Nadia Sol"], ["Paper Moon Motel", "The Paper Lanterns"], ["Northbound, Again", "Orrin Vale"],
  ["Small Hours", "Velvet Arcade"], ["Copper Light", "Kite Theory"], ["Tidewater", "Sable Coast"], ["Afterglow Avenue", "Lumen Drive"], ["Ferns", "Hollow Pines"], ["Saltwater Choir", "Juno Reyes"]];
const ALBUMS = [["Neon Tides", "Velvet Arcade"], ["Quiet Orbit", "Nadia Sol"], ["Lantern Season", "The Paper Lanterns"], ["Vale", "Orrin Vale"],
  ["Meridian Lines", "Moth & Meridian"], ["Theory of Kites", "Kite Theory"], ["Drive", "Lumen Drive"], ["Coastal", "Sable Coast"], ["Pines", "Hollow Pines"], ["Reyes", "Juno Reyes"]];

/** A full calendar year from Spotify history, with Last.fm overlapping in three months. */
export function doc2024() {
  return {
    year: 2024, plays: 14_832,
    qualification: { qualified: 11_210, source_asserted: 3_622, indeterminate: 214, not_qualified: 1_904 },
    excluded: { private_session: 0, duplicate_confirmed: 0 }, duplicate_suspects_counted: 12,
    listening_ms_measured: 11_210 * 203_000,
    duration_coverage: { listens_measured: 11_210, listens_unmeasured: 3_622, share_measured: 0.7558 },
    active_days: 351, longest_streak_days: 96,
    top_artists: ARTISTS.map((n, i) => item(i + 1, n, Math.round(1210 / (1 + i * 0.42)))),
    top_tracks: TRACKS.map(([n, a], i) => item(i + 1, n, Math.round(212 / (1 + i * 0.31)), { artist: a })),
    top_albums: ALBUMS.map(([n, a], i) => item(i + 1, n, Math.round(640 / (1 + i * 0.37)), { artist: a, key: String(9000 + i) })),
    top_month: { month: "2024-10", plays: 1_688 },
    new_artists: 312, new_tracks: 2_140, new_albums: 488,
    top_new_artists: [item(1, "Kite Theory", 402), item(2, "Lumen Drive", 288), item(3, "Juno Reyes", 151), item(4, "Ada Marlowe", 97), item(5, "Fen & Fable", 64)],
    first_year_of_data: false, peak_hour: 22, peak_weekday: 5,
    sources: { spotify_extended: 11_210, lastfm_export: 3_622 },
    months_with_multiple_sources: ["2024-04", "2024-05", "2024-06"],
  };
}

/** A Spotify-only year with one month missing from the export (February). */
export function doc2025() {
  return {
    ...doc2024(), year: 2025, plays: 12_404,
    qualification: { qualified: 12_404, source_asserted: 0, indeterminate: 180, not_qualified: 1_502 },
    listening_ms_measured: 12_404 * 198_000, duration_coverage: { listens_measured: 12_404, listens_unmeasured: 0, share_measured: 1 },
    active_days: 322, longest_streak_days: 58, top_month: { month: "2025-08", plays: 1_402 },
    top_artists: [...ARTISTS.slice(1), ARTISTS[0]].map((n, i) => item(i + 1, n, Math.round(990 / (1 + i * 0.4)))),
    new_artists: 205, new_tracks: 1_720, peak_hour: 17, peak_weekday: 7,
    sources: { spotify_extended: 12_404 }, months_with_multiple_sources: [],
  };
}

/** The first year on record, from March, with no measured duration (Last.fm only). */
export function doc2023() {
  return {
    ...doc2024(), year: 2023, plays: 6_120,
    qualification: { qualified: 0, source_asserted: 6_120, indeterminate: 0, not_qualified: 0 },
    listening_ms_measured: 0, duration_coverage: { listens_measured: 0, listens_unmeasured: 6_120, share_measured: 0 },
    active_days: 240, longest_streak_days: 31, top_month: { month: "2023-07", plays: 802 },
    new_artists: 640, new_tracks: 3_010, first_year_of_data: true, peak_hour: 8, peak_weekday: 1,
    sources: { lastfm_export: 6_120 }, months_with_multiple_sources: [],
  };
}

/** The year in progress, recorded only by the Companion since 3 December. */
export function doc2026() {
  return {
    ...doc2024(), year: 2026, plays: 186,
    qualification: { qualified: 171, source_asserted: 15, indeterminate: 9, not_qualified: 40 },
    listening_ms_measured: 186 * 194_000, duration_coverage: { listens_measured: 186, listens_unmeasured: 0, share_measured: 1 },
    active_days: 8, longest_streak_days: 8, top_month: { month: "2026-12", plays: 186 },
    top_artists: ARTISTS.slice(0, 7).map((n, i) => item(i + 1, n, Math.round(31 / (1 + i * 0.5)))),
    top_tracks: TRACKS.slice(0, 6).map(([n, a], i) => item(i + 1, n, Math.round(9 / (1 + i * 0.3)), { artist: a })),
    top_albums: ALBUMS.slice(0, 5).map(([n, a], i) => item(i + 1, n, Math.round(20 / (1 + i * 0.4)), { artist: a })),
    new_artists: 7, first_year_of_data: false, peak_hour: 19, peak_weekday: 6,
    sources: { companion: 186 }, months_with_multiple_sources: [],
  };
}

const src = (first, last, extra = {}) => ({ first_day: first, last_day: last, gap_months: [], months_with_listens: 0, plays: 0, ...extra });

/** A vault with Last.fm from March 2023, Spotify history 2024–2025 and the Companion since December 2026. */
export function coverageMixed() {
  return {
    sources: {
      lastfm_export: src("2023-03-04", "2024-06-29"),
      spotify_extended: src("2024-01-01", "2025-12-31", { gap_months: ["2025-02"] }),
      companion: src("2026-12-03", "2026-12-10"),
    },
    months_with_multiple_sources: ["2024-04", "2024-05", "2024-06"],
    meta: META,
  };
}

/** A vault holding nothing but the Companion's recent recording. */
export function coverageCompanionOnly() {
  return { sources: { companion: src("2026-12-03", "2026-12-10") }, months_with_multiple_sources: [], meta: META };
}

export function syntheticVault({ companionOnly = false } = {}) {
  const docs = companionOnly ? { 2026: doc2026() } : { 2023: doc2023(), 2024: doc2024(), 2025: doc2025(), 2026: doc2026() };
  return {
    meta: META,
    years: Object.keys(docs).map(Number),
    docs,
    coverage: companionOnly ? coverageCompanionOnly() : coverageMixed(),
  };
}

/**
 * The all-years view of the same synthetic vault, in the shape of
 * lde_stats('year') and lde_top(kind, 'all' | 'YYYY', n) (LDE.5).
 */
export function syntheticAllTime({ companionOnly = false } = {}) {
  const { docs } = syntheticVault({ companionOnly });
  const firstDays = { 2023: "2023-03-04", 2024: "2024-01-01", 2025: "2025-01-01", 2026: "2026-12-03" };
  const rows = Object.values(docs).map((d) => ({
    period: String(d.year), plays: d.plays, qualified: d.qualification.qualified, source_asserted: d.qualification.source_asserted,
    indeterminate: d.qualification.indeterminate, not_qualified: d.qualification.not_qualified,
    listening_ms_measured: d.listening_ms_measured, listens_measured: d.duration_coverage.listens_measured,
    listens_unmeasured: d.duration_coverage.listens_unmeasured, share_measured: d.duration_coverage.share_measured,
    active_days: d.active_days, first_day: firstDays[d.year], last_day: d.year === 2026 ? "2026-12-10" : `${d.year}-12-31`,
    by_source: d.sources, possible_double_count: d.months_with_multiple_sources.length > 0,
  }));
  const merge = (kind) => {
    const by = new Map();
    for (const d of Object.values(docs)) for (const x of d[kind]) {
      const k = `${x.name}\u0001${x.artist || ""}`;
      const y = by.get(k) || { ...x, plays: 0, active_days: 0, first_day: `${d.year}-01-01`, last_day: `${d.year}-12-31` };
      y.plays += x.plays; y.active_days += x.active_days;
      if (`${d.year}` < y.first_day.slice(0, 4)) y.first_day = `${d.year}-02-11`;
      if (`${d.year}` > y.last_day.slice(0, 4)) y.last_day = d.year === 2026 ? "2026-12-09" : `${d.year}-11-20`;
      by.set(k, y);
    }
    return [...by.values()].sort((a, b) => b.plays - a.plays).map((x, i) => ({ ...x, rank: i + 1 }));
  };
  const top = { artist: merge("top_artists"), track: merge("top_tracks"), album: merge("top_albums") };
  return {
    stats: { grain: "year", periods: rows.length, rows, meta: META },
    top: (kind, period, limit) => ({
      kind, period, entities: 999,
      items: (period === "all" ? (kind === "track" ? [...top.track, ...extraTracks("all")] : top[kind]) : /^\d{4}-\d{2}$/.test(period) ? monthTop(docs, kind, period)
        : [...(docs[period]?.[`top_${kind}s`] || []), ...(kind === "artist" ? extraArtists(docs[period]) : []), ...(kind === "track" ? extraTracks(period) : [])]).slice(0, limit),
      possible_double_count_months: period === "all" && !companionOnly ? ["2024-04", "2024-05", "2024-06"] : [],
      meta: META,
    }),
  };
}

// Artists beyond the year's top five (the vault's longer list): invented names, small counts.
function extraArtists(doc) {
  if (!doc) return [];
  return ["Kite Theory", "Lumen Drive", "Sable Coast", "Hollow Pines", "Juno Reyes", "Brass Lighthouse"]
    .map((name, i) => item(6 + i, name, Math.max(3, Math.round(doc.plays / (80 + i * 35)))));
}

// A month's artists: a deterministic slice of the year, with Velvet Arcade
// rising in the month after its March 2024 show (for "after the show").
function monthTop(docs, kind, ym) {
  const doc = docs[ym.slice(0, 4)];
  if (!doc || (kind !== "artist" && kind !== "track")) return [];
  const m = Number(ym.slice(5, 7));
  if (kind === "track") {
    // One song leads each month (a rotation of the year's songs; "Glass Harbour" in March and April).
    const lead = m === 3 || m === 4 ? 0 : (m * 3) % doc.top_tracks.length;
    return doc.top_tracks.map((x, i) => ({ ...x, plays: i === lead ? 30 + ((m * 13) % 40) + (m === 4 ? 60 : 0) : 5 + (i % 7) }))
      .sort((a, b) => b.plays - a.plays).map((x, i) => ({ ...x, rank: i + 1 }));
  }
  return [...doc.top_artists, ...extraArtists(doc)].map((x, i) => {
    let plays = Math.max(0, Math.round(x.plays / 12 * (0.7 + ((m * 7 + i * 3) % 6) / 10)));
    if (x.name === "Velvet Arcade" && ym === "2024-02") plays = 41;
    if (x.name === "Velvet Arcade" && ym === "2024-04") plays = 163;
    return { ...x, plays };
  }).filter((x) => x.plays > 0).sort((a, b) => b.plays - a.plays).map((x, i) => ({ ...x, rank: i + 1 }));
}

/**
 * A SYNTHETIC concert archive (the site's data/archive.json shape) and artist
 * origins: invented artists, venues and cities, so no real diary is shown.
 */
export function syntheticConcerts() {
  const c = (date, artist, venue, city, country, extra = {}) => ({ id: `syn-${date}-${artist}`, artist, supportingArtists: [], lineup: [artist],
    date, venue, venueFamily: venue, city, country, isFestival: false, festivalName: null, ...extra });
  const concerts = [
    c("2009-06-12", "Brass Lighthouse", "The Foundry", "Harbourtown", "Netherlands"),
    c("2014-10-03", "Nadia Sol", "Club Meridian", "Eastvale", "GR"),
    c("2019-07-20", "Summer Static", "Dune Park", "Saltmere", "NL", { isFestival: true, festivalName: "Summer Static", lineup: ["The Paper Lanterns", "Kite Theory", "Hollow Pines", "Marrow Bloom"] }),
    c("2023-05-18", "Orrin Vale", "The Foundry", "Harbourtown", "Netherlands"),
    c("2023-11-02", "Velvet Arcade", "Club Meridian", "Eastvale", "Greece"),
    c("2024-01-26", "Lumen Drive", "The Foundry", "Harbourtown", "Netherlands", { lineup: ["Lumen Drive", "Glass Wolves"] }),
    c("2024-03-14", "Velvet Arcade", "The Foundry", "Harbourtown", "Netherlands"),
    c("2024-05-09", "Nadia Sol", "Hall Seven", "Northbridge", "Denmark"),
    c("2024-06-21", "Summer Static", "Dune Park", "Saltmere", "NL", { isFestival: true, festivalName: "Summer Static", lineup: ["Moth & Meridian", "Sable Coast", "Marrow Bloom", "Glass Wolves"] }),
    c("2024-09-27", "Orrin Vale", "Club Meridian", "Eastvale", "Greece"),
    c("2024-11-15", "The Paper Lanterns", "The Foundry", "Harbourtown", "Netherlands"),
    c("2025-04-04", "Kite Theory", "Hall Seven", "Northbridge", "Denmark"),
    c("2025-10-10", "Velvet Arcade", "The Foundry", "Harbourtown", "Netherlands"),
    c("2026-12-20", "Hollow Pines", "The Foundry", "Harbourtown", "Netherlands"),
  ];
  const o = (name, country, countryName) => [name.toLowerCase(), { name, country, countryName }];
  const origins = Object.fromEntries([
    o("Velvet Arcade", "GB", "United Kingdom"), o("Nadia Sol", "GR", "Greece"), o("The Paper Lanterns", "US", "United States"),
    o("Orrin Vale", "IE", "Ireland"), o("Moth & Meridian", "GB", "United Kingdom"), o("Kite Theory", "NL", "Netherlands"),
    o("Lumen Drive", "SE", "Sweden"), o("Sable Coast", "AU", "Australia"), o("Juno Reyes", "US", "United States"),
    o("Hollow Pines", "CA", "Canada"), o("Brass Lighthouse", "NL", "Netherlands"),
  ]);
  return { concerts, origins };
}

// Songs beyond the top five, for the setlist stories: "Tidewater Hymn" was
// first played three days after Nadia Sol played it on 9 May 2024.
function extraTracks(period) {
  if (period !== "all" && period !== "2024") return [];
  return [item(6, "Tidewater Hymn", 64, { artist: "Nadia Sol", first_day: "2024-05-12", last_day: "2024-12-02" }),
    item(7, "Lantern Light", 22, { artist: "The Paper Lanterns", first_day: "2023-02-01", last_day: "2024-11-30" })];
}

/** SYNTHETIC setlists (setlist.fm shape) for some synthetic concerts, and planned shows. */
export function syntheticSetlists() {
  const set = (artist, songs, matchType = "exact") => ({ [artist.toLowerCase()]: { artist, sets: [{ name: "Set", songs }], songCount: songs.length, matchType } });
  return {
    "syn-2024-03-14-Velvet Arcade": { artists: set("Velvet Arcade", ["Neon Tides", "Glass Harbour", "Arcade Lights", "Small Hours", "Blue Hour", "Static", "Afterimage", "Last Tram"]) },
    "syn-2024-05-09-Nadia Sol": { artists: set("Nadia Sol", ["Quiet Orbit", "Tidewater Hymn", "Low Sun"]) },
    "syn-2024-11-15-The Paper Lanterns": { artists: set("The Paper Lanterns", ["Paper Moon Motel", "Lantern Light"], "similar-show") },
  };
}
export function syntheticPlanned() {
  const p = (date, artist, venue, city, ticket) => ({ id: `planned-${date}-${artist}`, artist, date, venue, city, country: "NL", isFestival: false, practical: { ticketBought: ticket } });
  return [p("2026-12-20", "Hollow Pines", "The Foundry", "Harbourtown", true), p("2027-02-17", "Orrin Vale", "Hall Seven", "Northbridge", true),
    p("2027-04-03", "Juno Reyes", "Club Meridian", "Eastvale", false), p("2027-06-19", "Kite Theory", "Dune Park", "Saltmere", false), p("2028-01-10", "Far Future", "X", "Y", false)];
}

/**
 * SYNTHETIC weekly artist series (lde_weekly_artist_series shape): Velvet
 * Arcade every week from February to August 2024 (27 weeks); Kite Theory
 * from October 2024 to July 2025 across the new year (44 weeks).
 */
export function syntheticWeekly() {
  const anchor = (y) => { const d = new Date(Date.UTC(y, 0, 1)); d.setUTCDate(1 + ((7 - d.getUTCDay()) % 7)); return d.toISOString().slice(0, 10); };
  const week_years = Object.fromEntries([2023, 2024, 2025, 2026].map((y) => [String(y), anchor(y)]));
  const span = (wy, from, to) => { const wk = []; for (let i = from; i <= to; i++) wk.push(i); return [wy, wk, wk.map((i) => 3 + (i % 5)), wk.map(() => 1)]; };
  const artists = [
    { rank: 1, key: "velvet arcade", name: "Velvet Arcade", plays: 4210, weeks: [span(2023, 40, 44), span(2024, 4, 30), span(2024, 33, 35), span(2025, 2, 6)] },
    { rank: 2, key: "nadia sol", name: "Nadia Sol", plays: 3100, weeks: [[2024, [1, 3, 5, 7, 9, 11, 13], [4, 4, 4, 4, 4, 4, 4], [1, 1, 1, 1, 1, 1, 1]]] },
    { rank: 3, key: "kite theory", name: "Kite Theory", plays: 1900, weeks: [span(2024, 40, 51), span(2025, 0, 31)] },
  ];
  return { available: true, week_years, artists, next_cursor: null, coverage: [], meta: META };
}

/** SYNTHETIC catalogue answers: release years and previews (an invented path on Apple's preview host) for the synthetic songs. */
const RELEASED = { "Glass Harbour": 2019, "Slow Satellites": 2008, "Paper Moon Motel": 1997, "Northbound, Again": 2024, "Small Hours": 2016,
  "Copper Light": 2021, "Tidewater": 1989, "Afterglow Avenue": 2012, "Ferns": 2024, "Saltwater Choir": 2003, "Tidewater Hymn": 2023 };
export function syntheticSongInfo({ track }) {
  const released = RELEASED[track] ?? null;
  return released ? { released, preview: `https://audio-ssl.itunes.apple.com/synthetic/${encodeURIComponent(track)}.m4a` } : null;
}
/** SYNTHETIC artist countries for names outside the concert origins. */
export function syntheticCountry({ artist }) {
  return { "Velvet Arcade": "GB", "Nadia Sol": "GR", "The Paper Lanterns": "US", "Orrin Vale": "IE", "Moth & Meridian": "GR", "Kite Theory": "NL",
    "Lumen Drive": "SE", "Sable Coast": "AU", "Hollow Pines": "CA", "Juno Reyes": "US" }[artist] || null;
}
