// artist-identity.js — one artist key for the whole app (Master Spec §8.2).
//
// Order of precedence, fixed:
//   1. a manual alias, listed below (as photos already have manual entries);
//   2. exact equality of the normalised key (lower case, accents removed,
//      white space collapsed — the key the vault, Self and the Archive use).
//
// There is NO third step. Fuzzy name matching (insights.js keysLikelyMatch:
// "Gonzales" ↔ "Chilly Gonzales") never merges two identities by itself.
// "The National" and "National" stay two artists; a name that is only
// probably the same person stays separate until an alias is added here.

export const ARTIST_ALIASES = Object.freeze([
  // Last.fm's artist database knows the person as "Gonzales"; the Archive
  // as "Chilly Gonzales". Same alias as js/identity.js artistKeys().
  Object.freeze(["chilly gonzales", "gonzales"]),
]);

export function artistKey(name) {
  return String(name ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}

const groupByKey = new Map();
for (const group of ARTIST_ALIASES) for (const key of group) groupByKey.set(key, group);

/** Every key that names this artist: the alias group, or just its own key. */
export function artistKeys(name) {
  const key = artistKey(name);
  if (!key) return [];
  return [...(groupByKey.get(key) || [key])];
}

/** The artist's canonical key (the first of its alias group) and all its keys. */
export function resolveArtist(name) {
  const keys = artistKeys(name);
  return keys.length ? { key: keys[0], keys } : null;
}

export function sameArtist(a, b) {
  const ra = resolveArtist(a), rb = resolveArtist(b);
  return !!ra && !!rb && ra.key === rb.key;
}

/**
 * The weekly series of one artist from a timeseries view, merging only the
 * keys of its alias group. `null` when the artist has no series at all.
 */
export function seriesFor(timeseries, name) {
  const keys = artistKeys(name);
  const artists = timeseries?.artists;
  if (!artists || !keys.length) return null;
  const found = keys.map((k) => artists[k]).filter(Boolean);
  if (!found.length) return null;
  if (found.length === 1) return found[0];
  const weeks = {};
  for (const a of found) for (const [w, n] of Object.entries(a.weeks || {})) weeks[w] = (weeks[w] || 0) + (Number(n) || 0);
  const firstSources = [...new Set(found.flatMap((a) => a.firstSources || []))];
  const name0 = found.slice().sort((x, y) => sumWeeks(y) - sumWeeks(x))[0].name;
  return { name: name0, weeks, ...(firstSources.length ? { firstSources } : {}) };
}

const sumWeeks = (a) => Object.values(a?.weeks || {}).reduce((s, n) => s + (Number(n) || 0), 0);

/** A count from a per-key index (identity artistCounts), summed over the alias group. */
export function countFor(index, name) {
  if (!index) return null;
  let total = 0, any = false;
  for (const k of artistKeys(name)) {
    if (Object.prototype.hasOwnProperty.call(index, k)) { total += Number(index[k]) || 0; any = true; }
  }
  return any ? total : null;
}

/** Look up a per-key object (images, origins) by any key of the artist. */
export function lookupBy(map, name) {
  for (const k of artistKeys(name)) {
    const v = map instanceof Map ? map.get(k) : map?.[k];
    if (v != null) return v;
  }
  return null;
}
