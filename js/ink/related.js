// related.js — "Follow the thread": related artists from the similarity
// cache the vault already keeps (read through the app bridge). Pure.
//
// Only fresh, valid cache entries whose seed IS this artist (exact
// identity) are used. Each door states its real reason: which provider
// relates the two, and what your own listening of the other artist is.
// No answer means no section: nothing is invented.

import { normalizeSimilarityEntry } from "../listening-data/similarity-cache.js";
import { artistKeys, resolveArtist, seriesFor } from "./artist-identity.js";

const TTL = 30 * 86400000;
const PROVIDER = { listenbrainz: "ListenBrainz", deezer: "Deezer" };

function* freshEntries(entries, now) {
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    let e;
    try { e = normalizeSimilarityEntry(raw, now); } catch { continue; }
    if (now - Date.parse(e.fetchedAt) >= TTL) continue;
    yield e;
  }
}

function rankRelated(name, entries, timeseries, limit) {
  const keys = artistKeys(name);
  if (!keys.length) return [];
  const targets = new Map();
  for (const e of entries) {
    if (!artistKeys(e.seed).some((k) => keys.includes(k))) continue;
    for (const edge of e.edges) {
      const r = resolveArtist(edge.artist);
      if (!r || r.keys.some((k) => keys.includes(k))) continue;
      const t = targets.get(r.key) || { key: r.key, name: edge.artist, sources: new Set() };
      t.sources.add(e.source);
      targets.set(r.key, t);
    }
  }
  const rows = [...targets.values()].map((t) => {
    const s = timeseries ? seriesFor(timeseries, t.name) : null;
    const plays = s ? Object.values(s.weeks).reduce((a, n) => a + (Number(n) || 0), 0) : 0;
    const by = [...t.sources].sort().map((x) => PROVIDER[x] || x).join(" and ");
    const yours = timeseries ? (plays ? `you've played them ${plays.toLocaleString("en-GB")} ${plays === 1 ? "time" : "times"}` : "not in your listening yet") : "";
    return { key: t.key, name: s?.name || t.name, plays, sources: t.sources.size, reason: `Related on ${by}${yours ? ` · ${yours}` : ""}` };
  });
  return rows.sort((a, b) => b.sources - a.sources || b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, limit);
}

export function relatedFor(name, entries, timeseries, { limit = 3, now = Date.now() } = {}) {
  return rankRelated(name, freshEntries(entries, now), timeseries, limit);
}

/** Validate the cache once for a batch of seed artists. The temporary index
 * keeps all fresh entries in input order, including multiple providers.
 * Canonical keys are exact alias groups, never fuzzy name matches. */
export function relatedForMany(names, entries, timeseries, { limit = 3, now = Date.now() } = {}) {
  const keys = new Map(names.map(name => [name, resolveArtist(name)?.key]));
  const bySeed = new Map([...keys.values()].filter(Boolean).map(key => [key, []]));
  if (bySeed.size) for (const e of freshEntries(entries, now)) {
    const rows = bySeed.get(resolveArtist(e.seed)?.key);
    if (rows) rows.push(e);
  }
  return new Map([...keys].map(([name, key]) => [name, rankRelated(name, bySeed.get(key) || [], timeseries, limit)]));
}
