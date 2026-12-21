// setlist-edit.js — the owner's own setlist of a night they saw.
//
// An edited setlist is stored in data/setlists.json under the same artist key
// as a fetched one, with matchType "manual". The setlist job never checks or
// replaces a manual result (scripts/lib/setlist-resolver.mjs). The result it
// replaced is kept once, under manual.original, so "Restore" can always put
// the fetched setlist back: nothing that was found is lost by editing.

// The same key as the setlist job's artistKey (scripts/lib/setlist-resolver.mjs).
export const setlistArtistKey = value => String(value || "").normalize("NFKD")
  .replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const setlistIdentity = (c, artist) =>
  JSON.stringify([artist, c.date, c.venue, c.city, c.country]);

export const MAX_SONGS = 120;
export const MAX_SETS = 8;
export const MAX_NAME = 200;

const REFERENCE = new Set(["similar-show", "tour-reference"]);
const clean = (value, max = MAX_NAME) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/**
 * A draft to edit: [{ name, songs: [{ name, cover }] }]. Starts from the
 * saved result (a likely setlist too, as a starting point), else one empty set.
 */
export function draftFrom(result) {
  const sets = (Array.isArray(result?.sets) ? result.sets : []).map(set => ({
    name: clean(set?.name) || "Set",
    songs: (Array.isArray(set?.songs) ? set.songs : []).map((song, i) => ({
      name: clean(song),
      cover: Array.isArray(set.coverArtists) && set.coverArtists.length === set.songs.length
        && typeof set.coverArtists[i] === "string" && set.coverArtists[i].trim() ? set.coverArtists[i].trim() : null,
    })).filter(song => song.name),
  })).filter(set => set.songs.length);
  return sets.length ? sets : [{ name: "Set", songs: [] }];
}

/** Move a song one place up (-1) or down (+1); across a set boundary it joins the neighbouring set. */
export function moveSong(draft, setIndex, songIndex, dir) {
  const sets = draft.map(set => ({ ...set, songs: set.songs.slice() }));
  const set = sets[setIndex];
  if (!set || !set.songs[songIndex] || (dir !== -1 && dir !== 1)) return sets;
  const target = songIndex + dir;
  if (target >= 0 && target < set.songs.length) {
    [set.songs[songIndex], set.songs[target]] = [set.songs[target], set.songs[songIndex]];
    return sets;
  }
  const next = sets[setIndex + dir];
  if (!next) return sets;
  const [song] = set.songs.splice(songIndex, 1);
  if (dir === -1) next.songs.push(song); else next.songs.unshift(song);
  return sets;
}

/** The draft as stored sets; null when it holds no song at all. */
export function setsFromDraft(draft) {
  const sets = (Array.isArray(draft) ? draft : []).slice(0, MAX_SETS).map(set => {
    const songs = (set.songs || []).map(song => ({ name: clean(song?.name), cover: clean(song?.cover) || null }))
      .filter(song => song.name);
    return { name: clean(set.name, 60) || "Set", songs };
  }).filter(set => set.songs.length);
  let total = 0;
  for (const set of sets) {
    set.songs = set.songs.slice(0, Math.max(0, MAX_SONGS - total));
    total += set.songs.length;
  }
  const kept = sets.filter(set => set.songs.length).map(set => ({
    name: set.name,
    songs: set.songs.map(song => song.name),
    ...(set.songs.some(song => song.cover) ? { coverArtists: set.songs.map(song => song.cover) } : {}),
  }));
  return kept.length ? kept : null;
}

function artistsOf(store, id) {
  const entry = store.setlists[id];
  if (!entry) return null;
  // The job's older single-result shape becomes the per-artist shape it reads.
  if (!entry.artists) store.setlists[id] = { artists: entry.artist ? { [setlistArtistKey(entry.artist)]: entry } : {} };
  return store.setlists[id].artists;
}

/** Save the owner's setlist (a draft, as from draftFrom) of `artist` at night `c`. */
export function applySetlistEdit(store, c, artist, draft, now = new Date().toISOString()) {
  if (!store || typeof store.setlists !== "object" || !store.setlists || Array.isArray(store.setlists)) throw new Error("Invalid setlists file");
  const name = clean(artist), key = setlistArtistKey(name);
  if (!c?.id || !key) throw new Error("Unknown night or artist");
  const stored = setsFromDraft(draft);
  if (!stored) throw new Error("Add at least one song.");
  const artists = artistsOf(store, c.id) || (store.setlists[c.id] = { artists: {} }).artists;
  const previous = artists[key] || null;
  const original = previous?.matchType === "manual"
    ? previous.manual?.original ?? null
    : previous ? structuredClone(previous) : null;
  const base = previous?.matchType === "manual" ? previous.manual?.original : previous;
  const exact = base?.matchType === "exact";
  artists[key] = {
    artist: previous?.artist || name,
    sets: stored,
    songCount: stored.reduce((n, set) => n + set.songs.length, 0),
    matchType: "manual",
    targetIdentity: setlistIdentity(c, previous?.artist || name),
    ...(stored.some(set => set.coverArtists) ? { coverMetadataVersion: 1 } : {}),
    // The source stays only when it is this very night on setlist.fm.
    ...(exact && base.sourceUrl ? { sourceUrl: base.sourceUrl } : {}),
    ...(exact && base.setlistFmId ? { setlistFmId: base.setlistFmId } : {}),
    manual: { editedAt: now, original },
  };
  return store;
}

/** Undo the owner's edit: the setlist that was found before comes back. */
export function restoreSetlist(store, c, artist) {
  const artists = artistsOf(store, c?.id);
  const key = setlistArtistKey(artist);
  const current = artists?.[key];
  if (current?.matchType !== "manual") return store;
  if (current.manual?.original) artists[key] = current.manual.original;
  else delete artists[key];
  if (!Object.keys(artists).length) delete store.setlists[c.id];
  return store;
}

export const isManual = result => result?.matchType === "manual";
export const isReference = result => REFERENCE.has(result?.matchType);
