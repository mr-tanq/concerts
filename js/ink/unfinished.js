// unfinished.js — Unfinished Business (Master Spec §9.1) and an artist's
// upcoming nights. Pure: the caller passes the data.
//
// Candidates are artists high in your vault listening (all years, or the
// last three) whom the Archive does not list as seen. Their concerts come
// from what the app already has: your planned nights and the public,
// verified concert catalogue that discovery already uses. No new source.
// Matching is by exact artist identity only (artist-identity.js).

import { isTributeBilling } from "../artist-lineup.js";
import { artistKeys, resolveArtist } from "./artist-identity.js";

export const UNFINISHED = Object.freeze({ overallTop: 100, recentTop: 50, recentYears: 3, minPlays: 10 });

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const verified = (u) => { try { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password; } catch { return false; } };

function billedNames(c) {
  return [c.artist, ...(c.supportingArtists || []), ...(c.lineup || [])].filter((n) => typeof n === "string" && n);
}

function billsArtist(c, keys) {
  return billedNames(c).some((n) => artistKeys(n).some((k) => keys.includes(k)));
}

// Shared eligibility rules for the standalone and batched lookups.
const plannedEligible = (c, today) => !!c?.date && !((c.endDate || c.date) < today);
function catalogueEligible(e, today) {
  return !!e && e.stale === false && !e.cancelled && DAY_RE.test(e.date || "")
    && !((e.endDate || e.date) < today) && Array.isArray(e.lineup)
    && verified(e.sourceUrl) && !isTributeBilling(e);
}

/** The artist's coming nights: planned first, then the public catalogue. */
export function upcomingFor(name, { planned = [], catalogue = null, today }) {
  const keys = artistKeys(name);
  if (!keys.length || !DAY_RE.test(today || "")) return [];
  const out = [];
  const seen = new Set();
  const key = (c) => `${c.date}|${String(c.venue || "").toLowerCase()}`;
  for (const c of planned) {
    if (!plannedEligible(c, today) || !billsArtist(c, keys)) continue;
    const k = key(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: "planned", id: c.id, date: c.date, endDate: c.endDate || c.date, venue: c.venue, city: c.city, country: c.country,
      isFestival: !!c.isFestival, festivalName: c.festivalName || null, ticketBought: c.practical?.ticketBought === true,
      headliner: artistKeys(c.artist).some((k2) => keys.includes(k2)) });
  }
  for (const e of catalogue?.events || []) {
    if (!catalogueEligible(e, today) || !billsArtist(e, keys)) continue;
    const k = key(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: "catalogue", date: e.date, endDate: e.endDate || e.date, venue: e.venue, city: e.city, country: e.country,
      isFestival: !!e.isFestival, festivalName: e.festivalName || null, url: e.sourceUrl, ticketUrl: verified(e.ticketUrl) ? e.ticketUrl : null,
      headliner: artistKeys(e.lineup[0]).some((k2) => keys.includes(k2)) });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function indexEligibleNights(rows, eligible, today, wanted) {
  const index = new Map();
  for (const row of rows) {
    if (!eligible(row, today)) continue;
    const added = new Set();
    for (const name of billedNames(row)) {
      const key = resolveArtist(name)?.key;
      if (!wanted.has(key) || added.has(key)) continue;
      added.add(key);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  return index;
}

/**
 * Many artists against the same snapshot. Index only the requested exact
 * artist identities once, retaining source order. The existing single-
 * artist lookup still decides deduplication, ticket/headliner flags and
 * sorting on the small matching subsets. Nothing is cached across calls.
 */
export function upcomingForMany(names, { planned = [], catalogue = null, today }) {
  const unique = [...new Set(names)];
  const keys = new Map(unique.map(name => [name, resolveArtist(name)?.key]));
  const wanted = new Set([...keys.values()].filter(Boolean));
  if (wanted.size < 2 || !DAY_RE.test(today || "")) {
    return new Map(unique.map(name => [name, upcomingFor(name, { planned, catalogue, today })]));
  }
  const planIndex = indexEligibleNights(planned, plannedEligible, today, wanted);
  const eventIndex = indexEligibleNights(catalogue?.events || [], catalogueEligible, today, wanted);
  return new Map(unique.map(name => [name, upcomingFor(name, {
    planned: planIndex.get(keys.get(name)) || [],
    catalogue: { events: eventIndex.get(keys.get(name)) || [] },
    today,
  })]));
}

/** Every artist key the Archive lists as seen. */
export function seenKeys(archive, seenOf) {
  const keys = new Set();
  for (const c of archive || []) for (const n of seenOf(c) || []) for (const k of artistKeys(n)) keys.add(k);
  return keys;
}

/** Artists ranked by vault plays, all-time and over the last three years. */
export function listeningRanks(timeseries, today) {
  const cutoff = `${Number(today.slice(0, 4)) - UNFINISHED.recentYears}${today.slice(4)}`;
  const rows = new Map();
  for (const a of Object.values(timeseries?.artists || {})) {
    const r = resolveArtist(a?.name);
    if (!r) continue;
    let plays = 0, recent = 0;
    for (const [w, n] of Object.entries(a.weeks || {})) {
      const v = Number(n) || 0;
      plays += v;
      if (w >= cutoff && w <= today) recent += v;
    }
    const prev = rows.get(r.key);
    if (prev) { prev.plays += plays; prev.recent += recent; if (plays > prev.top) { prev.name = a.name; prev.top = plays; } }
    else rows.set(r.key, { key: r.key, name: a.name, plays, recent, top: plays });
  }
  const list = [...rows.values()].filter((a) => a.plays >= UNFINISHED.minPlays);
  const byAll = list.slice().sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  const byRecent = list.filter((a) => a.recent > 0).sort((a, b) => b.recent - a.recent || a.name.localeCompare(b.name));
  byAll.forEach((a, i) => { a.rankAll = i + 1; });
  byRecent.forEach((a, i) => { a.rankRecent = i + 1; });
  return { byAll, byRecent, rows };
}

/**
 * Artists you listen to a lot and have never seen live, with their coming
 * nights. Only artists with at least one coming night are returned.
 */
export function unfinishedBusiness({ timeseries, archive, seenOf, planned, catalogue, today, limit = 8 }) {
  if (timeseries?.meta?.source !== "lde" || !DAY_RE.test(today || "")) return [];
  const seen = seenKeys(archive, seenOf);
  const { byAll, byRecent } = listeningRanks(timeseries, today);
  const pool = new Map();
  for (const a of byAll.slice(0, UNFINISHED.overallTop)) pool.set(a.key, a);
  for (const a of byRecent.slice(0, UNFINISHED.recentTop)) pool.set(a.key, a);
  const candidates = [...pool.values()].filter(a => !artistKeys(a.name).some(k => seen.has(k)));
  const nights = upcomingForMany(candidates.map(a => a.name), { planned, catalogue, today });
  const out = [];
  for (const a of candidates) {
    const upcoming = nights.get(a.name);
    if (!upcoming.length) continue;
    out.push({ ...a, upcoming, reason: reasonFor(a) });
  }
  return out.sort((x, y) => Math.min(x.rankAll ?? 1e9, x.rankRecent ?? 1e9) - Math.min(y.rankAll ?? 1e9, y.rankRecent ?? 1e9)).slice(0, limit);
}

export function reasonFor(a) {
  const all = a.rankAll && a.rankAll <= UNFINISHED.overallTop ? `#${a.rankAll} in your listening, all years` : null;
  const recent = a.rankRecent && a.rankRecent <= UNFINISHED.recentTop ? `#${a.rankRecent} over the last ${UNFINISHED.recentYears} years` : null;
  return [all, recent].filter(Boolean).join(" · ");
}
