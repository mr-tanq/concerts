#!/usr/bin/env node
// fetch-identity.mjs
//
// Last.fm's API sets no Access-Control-Allow-Origin header, so it can never
// be called directly from the browser — confirmed, not assumed. This runs
// server-side instead and writes data/identity.json, exactly the pattern
// already used for artist images (Deezer) and setlists (setlist.fm): the
// app only ever reads a static file for this tab, never talks to Last.fm
// itself. No new secret is needed — LASTFM_API_KEY and LASTFM_USER already
// exist for the concert-discovery pipeline.
//
// This is a "who are you" page, not a "what's happening right now" page —
// unlike Mirror, a periodic refresh (this runs on the same schedule as
// discovery) is not just acceptable but the more honest cadence for an
// identity built from listening habits rather than a single instant.

import { readFile, writeFile, rename } from "node:fs/promises";
import { count, readIdentityProfile } from "./lib/identity-profile.mjs";
import path from "node:path";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");
const OUT = path.join(ROOT, "data/identity.json");

const API_KEY = process.env.LASTFM_API_KEY;
const USER = process.env.LASTFM_USER;
if (!API_KEY || !USER) {
  console.error("Missing LASTFM_API_KEY or LASTFM_USER.");
  process.exit(1);
}

let previousSnapshot = null;
try {
  previousSnapshot = JSON.parse(await readFile(OUT, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const MIN_GAP_MS = 300;
let lastCall = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LASTFM_ERRORS = {
  2: "Invalid service",
  3: "Invalid method",
  4: "Authentication failed",
  5: "Invalid format",
  6: "Invalid parameters",
  7: "Invalid resource",
  8: "Last.fm operation failed",
  9: "Invalid session key",
  10: "Invalid API key; check LASTFM_API_KEY in GitHub secrets",
  11: "Last.fm service offline",
  13: "Invalid method signature",
  16: "Last.fm temporary error",
  26: "API key suspended by Last.fm",
  29: "Last.fm rate limit exceeded",
  33: "Pro required for Last.fm API reads",
};

function responseError(status, body) {
  const code = body?.error;
  const validCode = Number.isSafeInteger(code) && code > 0 && code < 1000;
  const message = typeof body?.message === "string" ? body.message : "";
  const bodyReason = /api key.{0,30}suspend|suspend.{0,30}api key/i.test(message) ? "API key suspended by Last.fm"
    : /invalid api key/i.test(message) ? "Invalid API key; check LASTFM_API_KEY in GitHub secrets"
    : /user.agent/i.test(message) ? "Last.fm rejected the User-Agent"
    : /user not found/i.test(message) ? "Last.fm user not found"
    : /rate limit/i.test(message) ? "Last.fm rate limit exceeded"
    : null;
  const detail = validCode
    ? `, Last.fm error ${code}: ${bodyReason || LASTFM_ERRORS[code] || "unrecognized Last.fm error"}`
    : `, ${bodyReason || "response reason unavailable"}`;
  return `${status ? `HTTP ${status}` : "Last.fm response"}${detail}`;
}

async function lastfm(method, params = {}, attempts = 3) {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();

  const url = new URL("https://ws.audioscrobbler.com/2.0/");
  url.searchParams.set("method", method);
  url.searchParams.set("user", USER);
  url.searchParams.set("api_key", API_KEY);
  url.searchParams.set("format", "json");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      let res;
      let body;
      try {
        res = await fetch(url, {
          signal: controller.signal,
          headers: { "User-Agent": "concerts-identity/1.0 (https://github.com/mr-tanq/concerts)" },
        });
        body = await res.json().catch(() => null);
      } finally {
        clearTimeout(timeout);
      }
      if (!res.ok) {
        const error = new Error(responseError(res.status, body));
        error.nonRetryable = [401, 403].includes(res.status) || [4, 9, 10, 26, 33].includes(body?.error);
        error.safe = true;
        throw error;
      }
      if (body?.error || !body) {
        const error = new Error(body?.error ? responseError(null, body) : "Invalid Last.fm response");
        error.nonRetryable = [4, 9, 10, 26, 33].includes(body?.error);
        error.safe = true;
        throw error;
      }
      if (method === "user.getinfo") readIdentityProfile(body, USER, previousSnapshot);
      return body;
    } catch (err) {
      const detail = err.safe ? err.message : "Request or response validation failed";
      if (err.nonRetryable || attempt === attempts - 1) {
        const message = `${method}: ${detail}`;
        console.error(`::error title=Identity fetch::Identity fetch: ${message}`);
        throw new Error(message);
      }
      console.warn(`${method} failed (${detail}), retrying...`);
      await sleep(1000 * (attempt + 1));
    }
  }
}

function toIso(unixSeconds) {
  if (!(typeof unixSeconds === "number"
    || (typeof unixSeconds === "string" && /^\d+$/.test(unixSeconds)))) return null;
  const n = Number(unixSeconds);
  const date = new Date(n * 1000);
  return Number.isSafeInteger(n) && n > 0 && Number.isFinite(date.getTime())
    ? date.toISOString() : null;
}

// --- profile ---
console.log("Fetching Last.fm identity...");
const info = await lastfm("user.getinfo");
const profile = readIdentityProfile(info, USER, previousSnapshot);

// --- top artists: overall + past month ---
// Full artist counts back every portrait, including artists outside the charts.
async function fetchAllArtists(period) {
  const artists = new Map();
  const pages = new Set();
  let rowsRead = 0;
  let incomplete = false;
  for (let page = 1; ; page++) {
    const json = await lastfm("user.gettopartists", { period, limit: 500, page });
    const attrs = json?.topartists?.["@attr"];
    const totalPages = Number(attrs?.totalPages);
    const total = Number(attrs?.total);
    if (attrs?.totalPages == null || attrs?.total == null
      || !Number.isSafeInteger(totalPages) || totalPages < 0
      || !Number.isSafeInteger(total) || total < 0
      || (total > 0 && totalPages < 1))
      throw new Error(`Invalid artist pagination for ${period}`);
    const batch = mapArtists(json);
    if (!batch.length && total > 0) {
      incomplete = true;
      break;
    }
    for (const artist of batch) {
      try {
        artist.playcount = count(artist.playcount, "artist playcount");
      } catch {
        artist.playcount = NaN;
      }
      if (typeof artist.name !== "string" || !artist.name.trim()
        || !Number.isSafeInteger(artist.playcount) || artist.playcount < 0)
        throw new Error(`Artist validation failed: ${JSON.stringify({
          period, page, name: artist.name ?? null, playcount: artist.playcount,
          reason: typeof artist.name !== "string" || !artist.name.trim()
            ? "missing-name" : "invalid-playcount"
        })}`);
      rowsRead++;
      const saved = artists.get(artist.name);
      // A repeated name is one artist, never an extra set of plays.
      if (!saved || artist.playcount > saved.playcount)
        artists.set(artist.name, artist);
    }
    const signature = JSON.stringify(batch.map((artist) => [artist.name, artist.playcount]));
    if (pages.has(signature)) {
      incomplete = true;
      break;
    }
    pages.add(signature);
    if (page >= Math.max(1, totalPages)) {
      incomplete = rowsRead !== total || artists.size !== rowsRead;
      break;
    }
  }
  if (incomplete) console.warn(`${period}: incomplete artist counts; counts are lower bounds.`);
  return {
    artists: [...artists.values()].sort((a, b) => b.playcount - a.playcount),
    complete: !incomplete,
  };
}

function artistCountIndex(artists) {
  const counts = Object.create(null);
  for (const artist of artists) {
    const key = normalizeArtistKey(artist.name);
    counts[key] = (counts[key] || 0) + artist.playcount;
  }
  return counts;
}

const overallArtistData = await fetchAllArtists("overall");
const monthArtistData = await fetchAllArtists("1month");
const samePreviousUser = String(previousSnapshot?.meta?.lastfmUser || "").toLowerCase() === USER.toLowerCase();
function artistData(data, period, ranking) {
  if (!data.complete && !data.artists.length && samePreviousUser &&
    (previousSnapshot?.[ranking]?.length || previousSnapshot?.artistCounts?.[period])) {
    return {
      artists: previousSnapshot?.[ranking] || [],
      counts: previousSnapshot?.artistCounts?.[period] || {},
      stale: true,
    };
  }
  return { artists: data.artists, counts: artistCountIndex(data.artists) };
}
const overall = artistData(overallArtistData, "overall", "topArtistsOverall");
const month = artistData(monthArtistData, "month", "topArtistsMonth");
const topArtistsOverall = overall.artists;
const topArtistsMonth = month.artists;

function mapArtists(json) {
  const arr = json?.topartists?.artist;
  return (Array.isArray(arr) ? arr : arr ? [arr] : []).map((a) => ({
    name: a.name,
    playcount: a.playcount,
    url: a.url || null,
  }));
}

// --- top tracks ---
const topTracksJson = await lastfm("user.gettoptracks", { period: "overall", limit: 12 });
const topTracksArr = topTracksJson?.toptracks?.track;
const topTracks = (Array.isArray(topTracksArr) ? topTracksArr : topTracksArr ? [topTracksArr] : []).map((t) => ({
  name: t.name,
  artist: t.artist?.name || "",
  playcount: count(t.playcount, "top-track playcount"),
  url: t.url || null,
}));

// --- top albums ---
const topAlbumsJson = await lastfm("user.gettopalbums", { period: "overall", limit: 8 });
const topAlbumsArr = topAlbumsJson?.topalbums?.album;
const topAlbums = (Array.isArray(topAlbumsArr) ? topAlbumsArr : topAlbumsArr ? [topAlbumsArr] : []).map((a) => {
  // Last.fm still serves real cover art for albums (unlike artist photos,
  // which they stopped licensing years ago) — take the largest variant.
  const images = Array.isArray(a.image) ? a.image : [];
  const image = images.filter((im) => im["#text"]).pop()?.["#text"] || null;
  return {
    name: a.name,
    artist: a.artist?.name || "",
    playcount: count(a.playcount, "top-album playcount"),
    url: a.url || null,
    image,
  };
});

// --- top tracks per artist, built from real scrobble history ---
//
// Last.fm deprecated user.getArtistTracks (error 27, confirmed against a
// live request — not an assumption), so "your top tracks by this artist"
// can no longer be asked for directly. Instead, a bounded window of actual
// recent scrobbles is fetched once below and grouped by artist locally.
// This also directly reuses the same fetch that produces recentTracks,
// rather than paying for it twice.
//
// Honest limitation: an artist with no scrobbles inside this window (i.e.
// nothing recent) will show no tracks in the app, even if you played them
// heavily years ago. Last.fm's remaining API gives no cheaper way to ask
// "everything you've ever played by X" — widening the window trades a
// slower job for deeper history, which can be revisited later if needed.
const RECENT_SCROBBLE_PAGES = 20;

function normalizeArtistKey(name) {
  return (name || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

async function fetchRecentScrobbles(maxPages) {
  const scrobbles = [];
  for (let page = 1; page <= maxPages; page++) {
    const json = await lastfm("user.getrecenttracks", { limit: 200, page });
    const arr = json?.recenttracks?.track;
    const tracks = Array.isArray(arr) ? arr : arr ? [arr] : [];
    if (!tracks.length) break;
    scrobbles.push(...tracks);
    const totalPages = Number(json?.recenttracks?.["@attr"]?.totalPages) || 1;
    if (page >= totalPages) break;
  }
  return scrobbles;
}

// --- recent scrobbles: one fetch, used for both recentTracks and the
// per-artist breakdown ---
console.log(`Fetching up to ${RECENT_SCROBBLE_PAGES} pages of recent scrobbles...`);
// The currently-playing entry (if any) has no date and an
// @attr.nowplaying flag — that's what Mirror already shows live, so it's
// excluded here to avoid saying the same thing twice.
const allScrobbles = (await fetchRecentScrobbles(RECENT_SCROBBLE_PAGES))
  .filter((t) => toIso(t.date?.uts));
console.log(`Fetched ${allScrobbles.length} scrobbles.`);

const recentTracks = allScrobbles
  .slice(0, 12)
  .map((t) => ({
    name: t.name,
    artist: t.artist?.["#text"] || "",
    playedAt: toIso(t.date.uts),
  }));

const topTracksByArtistCounts = new Map(); // artistKey -> Map(trackName -> count)
for (const t of allScrobbles) {
  const artistName = t.artist?.["#text"] || "";
  if (!artistName || !t.name) continue;
  const normalizedKey = normalizeArtistKey(artistName);
  const key = normalizedKey === "gonzales" ? "chilly gonzales" : normalizedKey;
  if (!topTracksByArtistCounts.has(key)) topTracksByArtistCounts.set(key, new Map());
  const trackMap = topTracksByArtistCounts.get(key);
  trackMap.set(t.name, (trackMap.get(t.name) || 0) + 1);
}
const topTracksByArtist = {};
for (const [key, trackMap] of topTracksByArtistCounts) {
  topTracksByArtist[key] = [...trackMap.entries()]
    .map(([name, playcount]) => ({ name, playcount }))
    .sort((a, b) => b.playcount - a.playcount)
    .slice(0, 8);
}

const now = new Date().toISOString();
const output = {
  $schema: "Listening Mirror Identity v1",
  meta: {
    lastUpdated: now, lastFetchedAt: now, lastfmUser: USER,
    artistCountsComplete: overallArtistData.complete && monthArtistData.complete,
    ...((overall.stale || month.stale) && { artistCountsStale: [overall.stale && "overall", month.stale && "month"].filter(Boolean) }),
  },
  profile,
  topArtistsOverall: topArtistsOverall.slice(0, 12),
  topArtistsMonth: topArtistsMonth.slice(0, 8),
  artistCounts: {
    overall: overall.counts,
    month: month.counts,
  },
  topTracksByArtist,
  topTracks,
  topAlbums,
  recentTracks,
};

function withoutTimestamps(snapshot) {
  if (!snapshot) return null;
  const { lastUpdated, lastFetchedAt, ...meta } = snapshot.meta || {};
  return { ...snapshot, meta };
}
if (previousSnapshot?.meta?.lastUpdated &&
  JSON.stringify(withoutTimestamps(previousSnapshot)) === JSON.stringify(withoutTimestamps(output))) {
  output.meta.lastUpdated = previousSnapshot.meta.lastUpdated;
}

await writeFile(OUT + ".tmp", JSON.stringify(output, null, 2) + "\n");
await rename(OUT + ".tmp", OUT);
console.log(
  `Wrote data/identity.json — ${profile.totalScrobbles} scrobbles, ` +
  `${output.topArtistsOverall.length} top artists, ${output.topTracks.length} top tracks, ` +
  `${output.topAlbums.length} top albums, ${output.recentTracks.length} recent plays.`
);
