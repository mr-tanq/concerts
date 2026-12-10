// SYNTHETIC Last.fm exports in the ghan.nl JSON shape (a root array of
// user.getRecentTracks pages), for LDE.3b tests. Every artist, track,
// album, MusicBrainz id, URL and user name here is invented; URLs use the
// reserved .invalid domain. Nothing comes from a real listening history.

import { createHash } from "node:crypto";

export const USER = "synthetic_listener_7";
const hex = (s) => createHash("sha256").update(s).digest("hex");
/** A deterministic, well-formed (but invented) MusicBrainz-style id. */
export const fakeMbid = (seed) => { const h = hex(`mbid:${seed}`); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

export const ARTISTS = [
  "Synthetic Ålborg Quartet", "Nébuleuse Synthétique", "合成オーケストラ", "Σύνθετο Σύνολο", "Синтетика",
  "סינתטי", "Emoji Echo 🎧", "Café del Synth", "Áccent Combining", "Plain Synthetic Band",
];
const TRACKS = ["Opening", "Ünder the Läke", "夜の信号", "Ωδή", "Песня", "Bridge 🌉", "Coda (Remastered 2011)", "Interlude", "Track & Field", "Ending"];
const ALBUMS = ["First Light", "", "第二", "Τρίτο", "Четвёртый", "Fifth"];

function image(seed) {
  return ["small", "medium", "large", "extralarge"].map((size) => ({ size, "#text": `https://img.lastfm.example.invalid/${size}/${hex(seed).slice(0, 24)}.jpg` }));
}

/** One scrobble entry exactly as the API returns it (plain or `extended=1` artist form). */
export function scrobble(i, uts, { extended = false, over = {} } = {}) {
  const a = ARTISTS[i % ARTISTS.length], t = `${TRACKS[(i * 7) % TRACKS.length]} ${i % 23}`, al = ALBUMS[i % ALBUMS.length];
  const artistMbid = i % 4 === 0 ? "" : fakeMbid(`artist:${a}`);
  const trackMbid = i % 3 === 0 ? "" : fakeMbid(`track:${a}:${t}`);
  const albumMbid = al && i % 5 !== 0 ? fakeMbid(`album:${a}:${al}`) : "";
  const date = new Date(uts * 1000);
  const item = {
    artist: extended
      ? { url: `https://www.last.fm.example.invalid/music/${encodeURIComponent(a)}`, name: a, image: image(`a${a}`), mbid: artistMbid }
      : { mbid: artistMbid, "#text": a },
    streamable: "0",
    image: image(`${i}`),
    mbid: trackMbid,
    album: { mbid: albumMbid, "#text": al },
    name: t,
    url: `https://www.last.fm.example.invalid/music/${encodeURIComponent(a)}/_/${encodeURIComponent(t)}`,
    date: { uts: String(uts), "#text": date.toUTCString().slice(5, 22) },
  };
  if (extended) item.loved = i % 9 === 0 ? "1" : "0";
  return { ...item, ...over };
}

export function nowPlaying(i, { extended = false } = {}) {
  const s = scrobble(i, 0, { extended });
  delete s.date;
  return { ...s, "@attr": { nowplaying: "true" } };
}

/**
 * A whole export: `count` scrobbles, newest first, `perPage` per page, a
 * now-playing entry on top of every `nowPlayingEvery`-th page (as when the
 * account was playing while the exporter ran), optional extra entries.
 *   boundaryDuplicates: page numbers p whose last record ALSO appears first on page p + 1
 *   sameSecond:         indexes whose scrobble gets the timestamp of the next one (another track)
 *   undated:            number of dated-less, not-now-playing entries to add (invalid)
 */
export function generateExport({ count = 1000, perPage = 200, end = Date.parse("2026-12-10T08:00:00Z"), stepS = 211,
  extended = false, nowPlayingEvery = 3, boundaryDuplicates = [], sameSecond = [], undated = 0, user = USER, first = 0 } = {}) {
  const endS = Math.floor(end / 1000);
  const items = [];
  for (let k = 0; k < count; k++) {
    const i = first + k;
    items.push(scrobble(i, endS - (first + k) * stepS, { extended }));
  }
  for (const i of sameSecond) if (items[i + 1]) items[i].date = { ...items[i + 1].date };
  for (let u = 0; u < undated; u++) { const s = scrobble(900_000 + u, 0, { extended }); delete s.date; items.splice(Math.min(items.length, 5 + u * 7), 0, s); }
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  const pages = [];
  for (let p = 0; p < totalPages; p++) {
    const track = items.slice(p * perPage, (p + 1) * perPage);
    if (nowPlayingEvery && p % nowPlayingEvery === 0) track.unshift(nowPlaying(800_000 + p, { extended }));
    pages.push({ track, "@attr": { user, totalPages: String(totalPages), page: String(p + 1), perPage: String(perPage), total: String(count) } });
  }
  for (const p of boundaryDuplicates) {
    const page = pages[p - 1], next = pages[p];
    if (page && next) next.track.splice(next.track[0]?.["@attr"]?.nowplaying ? 1 : 0, 0, structuredClone(page.track.at(-1)));
  }
  return pages;
}
