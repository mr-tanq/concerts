// Phase 2a: pure, memory-only discovery preview. Inputs are supplied by a
// future owner-session integration; this module has no network or persistence.
// Day-agenda matches are candidates, NOT verified concerts.
import { normalizeArtistKey } from "./provider.js";

const fold = name => normalizeArtistKey(name).replace(/[-\u2010-\u2015]/g, " ").replace(/\s+/g, " ").trim();
const day = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;

function podiumUrl(href, id) {
  try {
    const url = new URL(href, "https://www.podiuminfo.nl");
    if (url.protocol !== "https:" || !["podiuminfo.nl","www.podiuminfo.nl"].includes(url.hostname) ||
        url.username || url.password || url.port || !url.pathname.startsWith("/concert/"+id+"/")) return null;
    return url.origin + url.pathname;
  } catch { return null; }
}

function affinityIndex(affinity) {
  if (affinity?.private !== true || !Array.isArray(affinity.items) ||
      !Number.isSafeInteger(affinity.artists) || affinity.artists < affinity.items.length ||
      affinity.items.length > 500 || !affinity.items.length) throw Error("invalid_affinity");
  const meta = affinity.meta;
  if (meta?.build_id == null || meta?.projection_run_id == null ||
      typeof meta?.projection_hash !== "string" || !meta.projection_hash) throw Error("invalid_projection");
  const index = new Map();
  for (const row of affinity.items) {
    if (typeof row?.artist !== "string" || !fold(row.artist) ||
        typeof row.score !== "number" || !Number.isFinite(row.score) ||
        row.score < 0 || row.score > 1 || !Number.isSafeInteger(row.plays) || row.plays < 1)
      throw Error("invalid_affinity_item");
    const key = fold(row.artist);
    if (!index.has(key) || index.get(key).score < row.score)
      index.set(key, { name: row.artist, score: row.score });
  }
  return index;
}

function matches(names, index) {
  const found = new Map();
  for (const name of names) {
    if (typeof name !== "string") continue;
    const k = fold(name), match = index.get(k);
    if (match) found.set(k, match);
  }
  return [...found.values()].sort((a,b) => b.score-a.score || a.name.localeCompare(b.name));
}

function agendaNames(row, index) {
  const title = typeof row.rawTitle === "string" ? row.rawTitle : Array.isArray(row.lineup) ? row.lineup.join(" + ") : "";
  const whole = title.replace(/^Concert\s+/i, "").trim();
  if (index.has(fold(whole))) return [whole];
  return whole.split(/\s+[+•]\s+/).filter(Boolean);
}

/**
 * Pure preview for the owner. No candidate becomes a recommendation here.
 * A missing agenda day is unknown, not empty. A capped affinity projection
 * cannot be described as the entire music library.
 */
export function previewPodiumCandidates({ affinity, dayCacheEntries, startDate, endDate, now = Date.now() }) {
  if (!day(startDate) || !day(endDate) || startDate > endDate ||
      Date.parse(endDate)-Date.parse(startDate) > 366*86400000 || !Number.isFinite(now))
    throw Error("invalid_window");
  const index = affinityIndex(affinity);
  const candidates = new Map();
  let daysAvailable=0, daysMissing=0, daysStale=0, conflictingIds=0;
  const conflicts = new Set();
  for (let ts=Date.parse(startDate); ts<=Date.parse(endDate); ts+=86400000) {
    const date=new Date(ts).toISOString().slice(0,10);
    const entry=dayCacheEntries?.[date];
    if (!Array.isArray(entry?.candidates)) { daysMissing++; continue; }
    daysAvailable++;
    const checked=Date.parse(entry.checkedAt);
    const stale=!Number.isFinite(checked) || checked>now || now-checked>=20*3600000;
    if (stale) daysStale++;
    for (const row of entry.candidates) {
      const id=String(row?.concertId ?? "");
      if (!/^\d+$/.test(id) || conflicts.has(id)) continue;
      const url=podiumUrl(row.href,id);
      if (!url) continue;
      const found=matches(agendaNames(row,index),index);
      if (!found.length) continue;
      const old=candidates.get(id);
      // A duplicate with conflicting dates cannot be resolved from the index.
      if (old && old.date!==date) { candidates.delete(id); conflicts.add(id); conflictingIds++; continue; }
      if (!old || old.score<found[0].score)
        candidates.set(id,{ id, date, url, matchedArtists:found.map(a=>a.name),
          score:found[0].score, stale, verification:"required" });
    }
  }
  return { private:true, candidates:[...candidates.values()].sort((a,b)=>b.score-a.score ||
      a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
    coverage:{ affinityArtists:affinity.items.length, affinityTotal:affinity.artists,
      affinityTruncated:affinity.items.length<affinity.artists, daysAvailable, daysMissing, daysStale, conflictingIds },
    projection:{ buildId:affinity.meta.build_id, runId:affinity.meta.projection_run_id, hash:affinity.meta.projection_hash } };
}
