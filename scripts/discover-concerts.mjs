#!/usr/bin/env node
// discover-concerts.mjs
//
// A RECOMMENDATION engine, not an auto-planner. It never writes
// data/planned.json — the only path from "recommendation" to "planned" is
// an explicit user decision (swipe in the app, or the Plan concert Action).
//
// Pipeline:
//   1. Live Last.fm or validated saved listening signal (artists above minPlaycountToTrack)
//   2. Crawl Podiuminfo per-day agenda pages over the lookahead window
//   3. One recommendation per Podiuminfo concert id, matched against ALL
//      tracked artists at once
//   4. Score, exclude previously dismissed/planned/attended, publish
//
// PUBLICATION SAFETY — the run ends in one of three states:
//   SUCCESS  — crawl essentially complete; publish.
//   DEGRADED — listening snapshot, incomplete similar matches, or incomplete crawl; publish,
//              but say so loudly in the log.
//   FAILED   — the listening signal is unavailable, or too much of the
//              crawl is missing to trust the result. DO NOT publish; the
//              previous recommendations.json is left untouched.
// The guiding rule: an upstream outage must never be silently recorded as
// "you have no recommendations".
//
// Required secrets:
//   LASTFM_API_KEY, LASTFM_USER
//
// FORCE_REFRESH_DAYS=true bypasses day-cache freshness checks (without
// discarding the cache — entries are replaced only on successful fetch).
//
// DEBUG_ARTIST=<name> traces one artist end-to-end through the pipeline:
// whether it's tracked, whether the crawl confirmed it in any lineup, and
// at which filter each match was kept or dropped. Set it temporarily in
// the workflow's env: to answer "why isn't X showing up".

import { concertSearchEnd } from '../js/concert-search-window.js';
import { discoverFestivals,watchedFestivalUrls } from './sources/festivalinfo.mjs';
import {discoverOfficialFestivals} from './sources/official-festivals.mjs';
import {lastfmFetchJson, weightArtists, resolveListeningSignal} from "./lib/discovery-listening-signal.mjs";
import {mergeOfficialFestivalEvents} from './lib/merge-official-festivals.mjs';
import {festivalLineupRevisit,sameFestivalUpdate} from '../js/festival-revisit-model.js';
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { preserveManualConcerts, sameSearchConcert } from "../js/concert-search-model.js";
import {
  discoverEvents,
  normalizeArtistName,
  isTrackedName,
} from "./sources/podiuminfo.mjs";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");
const DAY_CACHE_PATH = path.join(ROOT, "data/podiuminfo-day-cache.json");
const FESTIVAL_CACHE_PATH = path.join(ROOT, "data/festivalinfo-cache.json");
const CONCERT_CACHE_PATH = path.join(ROOT, "data/podiuminfo-cache.json");
const RECS_PATH = path.join(ROOT, "data/recommendations.json");

// Publish thresholds — a crawl missing more than this fraction of days is
// too incomplete to overwrite a known-good file with.
const MAX_MISSING_DAY_FRACTION = 0.15;

async function loadJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

// Write via temp file + rename so a crash mid-write can't leave a
// half-written JSON file behind.
async function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2) + "\n");
  await rename(tmp, filePath);
}

const CONFIG = JSON.parse(await readFile(path.join(ROOT, "data/config.json"), "utf8"));
const ARCHIVE = JSON.parse(await readFile(path.join(ROOT, "data/archive.json"), "utf8"));
const PLANNED = JSON.parse(await readFile(path.join(ROOT, "data/planned.json"), "utf8"));
const HISTORY = JSON.parse(await readFile(path.join(ROOT, "data/recommendation-history.json"), "utf8"));

let DAY_CACHE = await loadJsonSafe(DAY_CACHE_PATH, { entries: {} });
if (!DAY_CACHE.entries) DAY_CACHE.entries = {};
let CONCERT_CACHE = await loadJsonSafe(CONCERT_CACHE_PATH, { entries: {} });
if (!CONCERT_CACHE.entries) CONCERT_CACHE.entries = {};
const FESTIVAL_CACHE = await loadJsonSafe(FESTIVAL_CACHE_PATH, {months:{},editions:{}});
const OFFICIAL_FESTIVAL_CACHE_PATH=path.join(ROOT,'data/official-festival-cache.json');
const OFFICIAL_FESTIVAL_CACHE=await loadJsonSafe(OFFICIAL_FESTIVAL_CACHE_PATH,{version:1,editions:{}});
const EXISTING_RECS = await loadJsonSafe(RECS_PATH, { concerts: [] });

const FORCE_REFRESH = process.env.FORCE_REFRESH_DAYS === "true";
if (FORCE_REFRESH) {
  // NOTE: we deliberately do NOT clear the cache here. Clearing it up-front
  // meant a failing refresh left us with nothing at all; instead each entry
  // is replaced only once a fresh fetch succeeds.
  console.log("FORCE_REFRESH_DAYS=true — bypassing freshness checks (cache retained as fallback).");
}

// ---------- 1. Listening signal ----------

async function getLastfmWeightedArtists() {
  const key = process.env.LASTFM_API_KEY;
  const user = process.env.LASTFM_USER;
  if (!key || !user) throw new Error("Last.fm not configured (set LASTFM_API_KEY and LASTFM_USER)");

  const topUrl = `https://ws.audioscrobbler.com/2.0/?method=user.gettopartists&user=${user}&api_key=${key}&format=json&period=overall&limit=1000`;
  const recentUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${user}&api_key=${key}&format=json&limit=200`;

  const [top, recent] = await Promise.all([lastfmFetchJson(topUrl), lastfmFetchJson(recentUrl)]);

  if (!Array.isArray(top?.topartists?.artist) || !top.topartists.artist.length || !Array.isArray(recent?.recenttracks?.track)) throw new Error("Invalid live listening response");
  const weighted = new Map();
  for (const a of top?.topartists?.artist || []) {
    if (typeof a?.name !== "string" || !a.name.trim() || !/^\d+$/.test(String(a.playcount)) || !Number.isSafeInteger(Number(a.playcount))) throw new Error("Invalid live artist counts");
    weighted.set(normalizeArtistName(a.name), {
      name: a.name,
      playcount: Number(a.playcount) || 0,
      recentPlays: 0,
    });
  }
  for (const t of recent?.recenttracks?.track || []) {
    const name = t.artist?.["#text"];
    if (!name) continue;
    const k = normalizeArtistName(name);
    const entry = weighted.get(k) || { name, playcount: 0, recentPlays: 0 };
    entry.recentPlays += 1;
    weighted.set(k, entry);
  }

  const list = [...weighted.values()];
  if (list.length === 0) throw new Error("Last.fm returned no artists — refusing to treat that as a real empty library");

  return weightArtists(list);
}

// ---------- 1b. Similar artists ----------
//
// Direct matching only ever surfaces artists already in the listening
// history, which means discovery can never tell you about a band you'd love
// but haven't found yet. Last.fm's artist.getSimilar closes that gap.
//
// These are kept strictly second-class: a similar-artist match scores from a
// lower base than a direct one and carries the seed artist in its reason, so
// a real favourite always outranks a suggestion and you can always see WHY
// something was suggested. A name that is both listened-to and similar to
// something else stays a direct match.

async function getSimilarArtists(topArtists, cfg) {
  const key = process.env.LASTFM_API_KEY;
  const perSeed = cfg.discovery.similarArtistsPerSeed ?? 15;
  const seedCount = cfg.discovery.similarSeedCount ?? 40;

  // Seed from the strongest listening signal only. Going deeper adds a long
  // tail of weak suggestions and one API call each for very little gain.
  const seeds = [...topArtists]
    .sort((a, b) => (b.frequencyScore + b.recencyScore) - (a.frequencyScore + a.recencyScore))
    .slice(0, seedCount);

  const similar = new Map(); // normalized name -> { name, similarity, via }
  let failures = 0;

  for (const seed of seeds) {
    const url = `https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar` +
      `&artist=${encodeURIComponent(seed.name)}&api_key=${key}&format=json&limit=${perSeed}&autocorrect=1`;
    try {
      const json = await lastfmFetchJson(url, 2);
      for (const a of json?.similarartists?.artist || []) {
        if (!a?.name) continue;
        const k = normalizeArtistName(a.name);
        const match = Number(a.match) || 0;
        const prev = similar.get(k);
        // Keep the strongest link, and remember which favourite it came from.
        if (!prev || match > prev.similarity) {
          similar.set(k, { name: a.name, similarity: match, via: seed.name });
        }
      }
    } catch (err) {
      failures++;
      console.warn(`similar-artists lookup failed for "${seed.name}": ${err.message}`);
      if (err.permanent) return {artists: similar, complete: false};
    }
  }

  if (failures === seeds.length && seeds.length > 0) {
    // Every call failed — almost certainly an API problem, not a real absence.
    // Discovery still works on direct matches alone, so this degrades rather
    // than aborting.
    console.warn("All similar-artist lookups failed — continuing with direct matches only.");
    return {artists: new Map(), complete: false};
  }

  console.log(`Similar artists: ${similar.size} candidates from ${seeds.length} seeds (${failures} lookups failed).`);
  return {artists: similar, complete: failures === 0};
}

// ---------- 2. Identity & migration ----------

const slug = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

// Canonical id, stable across artist/venue/date text changes.
function makeRecId(concertId, source = "podiuminfo") {
  return `rec-${source}-${concertId}`;
}

// The pre-migration id scheme was per-matched-artist, so one concert could
// have produced several. We regenerate all of them to check history, so a
// concert you already dismissed or planned under the old scheme stays gone.
function legacyRecIds(event) {
  return event.matchedTracked.map((artist) => `rec-${slug(artist)}-${slug(event.venue)}-${event.date}`);
}

function isExcluded(event, excludedIds) {
  if (excludedIds.has(makeRecId(event.concertId, event.source))) return true;
  return legacyRecIds(event).some((id) => excludedIds.has(id));
}

// Primary archive identity is source + sourceId; artist/date/venue is kept
// only as a fallback for records added before sourceId existed.
function alreadyInArchive(event, archiveConcerts) {
  return archiveConcerts.some((c) => {
    if (c.source === (event.source || "podiuminfo") && c.sourceId && String(c.sourceId) === String(event.concertId)) return true;
    if (c.date !== event.date) return false;
    if (event.isFestival && normalizeArtistName(c.festivalName || c.artist) === normalizeArtistName(event.festivalName)) return true;
    if (normalizeArtistName(c.venue) !== normalizeArtistName(event.venue)) return false;
    return event.matchedTracked.some((a) => normalizeArtistName(a) === normalizeArtistName(c.artist));
  });
}

// ---------- 3. Scoring ----------

function scoreEvent(event, signalByName, similarByName, cfg) {
  const w = cfg.scoring.weights;
  const reasons = [];

  // Classify every tracked artist on this bill: directly listened to, or
  // merely similar to something you listen to.
  const ranked = event.matchedTracked
    .map((name) => {
      const key = normalizeArtistName(name);
      const signal = signalByName.get(key) || null;
      const similar = signal ? null : similarByName.get(key) || null;
      const strength = signal
        ? 1 + signal.frequencyScore + signal.recencyScore   // direct always outranks similar
        : (similar?.similarity ?? 0);
      return { name, signal, similar, strength };
    })
    .sort((a, b) => (b.strength - a.strength) || a.name.localeCompare(b.name));

  const primary = ranked[0];
  let score;

  if (primary.signal) {
    score = w.directArtistMatch;
    reasons.push(`Known artist: ${primary.name}`);
    score += w.listeningFrequency * primary.signal.frequencyScore;
    score += w.listeningRecency * primary.signal.recencyScore;
    if (primary.signal.recencyScore > 0.3) reasons.push("Recently in rotation");
  } else {
    // Lower base so a suggestion can't outrank a real favourite, and the
    // seed artist is always named — an unexplained recommendation is
    // impossible to trust or dismiss on purpose.
    score = w.similarArtistMatch ?? 20;
    score += (w.similarityStrength ?? 22) * (primary.similar?.similarity ?? 0);
    reasons.push(`Similar to ${primary.similar?.via ?? "your listening"}`);
  }

  // A bill carrying several artists you already follow is genuinely more
  // interesting than one with a single match.
  const directCount = ranked.filter((r) => r.signal).length;
  if (directCount > 1) {
    score += Math.min((directCount - 1) * 4, 12);
    reasons.push(`${directCount} tracked artists on this bill`);
  }

  if (event.country === cfg.location.homeCountry) score += w.distanceBonus;

  score = Math.round(Math.min(100, Math.max(0, score)));
  const label =
    score >= 70 ? "Excellent match" : score >= 45 ? "Strong match" : score >= 25 ? "Possible match" : "Weak match";

  return {
    displayArtist: primary.name,
    match: {
      score,
      label,
      matchedBy: primary.signal ? "direct" : "similar",
      reason: reasons.join(" · "),
      matchedArtists: ranked.map((r) => r.name),
      similarVia: primary.signal ? null : (primary.similar?.via ?? null),
    },
  };
}

// ---------- 4. Cache pruning ----------

function pruneCaches({ today, lookaheadEnd, protectedConcertIds }) {
  const dayFloor = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const dayCeil = new Date(new Date(lookaheadEnd + "T00:00:00Z").getTime() + 30 * 86400000)
    .toISOString()
    .slice(0, 10);

  let removedDays = 0;
  for (const [dateStr, entry] of Object.entries(DAY_CACHE.entries)) {
    const malformed = !entry || !Array.isArray(entry.candidates) || !entry.checkedAt;
    if (malformed || dateStr < dayFloor || dateStr > dayCeil) {
      delete DAY_CACHE.entries[dateStr];
      removedDays++;
    }
  }

  const concertFloor = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  let removedConcerts = 0;
  for (const [concertId, entry] of Object.entries(CONCERT_CACHE.entries)) {
    if (protectedConcertIds.has(String(concertId))) continue;
    const malformed = !entry || !entry.date || !Array.isArray(entry.lineup);
    if (malformed || entry.date < concertFloor) {
      delete CONCERT_CACHE.entries[concertId];
      removedConcerts++;
    }
  }

  if (removedDays || removedConcerts) {
    console.log(`Pruned ${removedDays} day entries and ${removedConcerts} concert entries from caches.`);
  }
}

// ---------- 5. Main ----------

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  const lookaheadEnd = concertSearchEnd(today, CONFIG.discovery);

  // Live provider is optional; only failure of both sources is fatal.
  let listening;
  try {
    listening = await resolveListeningSignal({loadLive: getLastfmWeightedArtists,
      loadSnapshot: () => loadJsonSafe(path.join(ROOT, "data/identity.json"), null),
      expectedUser: process.env.LASTFM_USER});
  } catch (err) {
    console.error(`FAILED: could not load the listening signal — ${err.message}`);
    console.error("Refusing to publish: neither live listening data nor a valid snapshot is available.");
    console.error("data/recommendations.json left untouched.");
    process.exit(1);
  }

  const {signals, ...listeningMeta} = listening;
  if (listeningMeta.providerFailure) console.warn(listeningMeta.providerFailure);
  console.log(`Listening source: ${listeningMeta.source}; fetched ${listeningMeta.fetchedAt}; recency available: ${listeningMeta.recencyAvailable}`);
  const signalByName = new Map(signals.map((s) => [normalizeArtistName(s.name), s]));
  const minPlaycount = CONFIG.discovery.minPlaycountToTrack ?? 0;
  const listenedNames = signals.filter((s) => s.playcount > minPlaycount).map((s) => s.name);

  // Optional second layer: artists Last.fm considers similar to your
  // favourites. Failure here is non-fatal — discovery still works on direct
  // matches, so a Last.fm hiccup degrades the results rather than the run.
  let similarByName = new Map();
  let similarComplete = !CONFIG.discovery.includeSimilarArtists;
  if (CONFIG.discovery.includeSimilarArtists && listening.source === "live") {
    try {
      const expansion = await getSimilarArtists(
        signals.filter((s) => s.playcount > minPlaycount),
        CONFIG
      );
      similarByName = expansion.artists;
      similarComplete = expansion.complete;
    } catch (err) {
      console.warn(`Similar-artist expansion skipped: ${err.message}`);
    }
  }

  if (!similarComplete) console.warn("Similar-artist expansion incomplete; continuing with available matches.");

  // An artist you actually listen to is never demoted to "similar", so the
  // direct signal always wins when a name appears in both.
  for (const key of signalByName.keys()) similarByName.delete(key);

  const trackedArtistNames = [
    ...listenedNames,
    ...[...similarByName.values()].map((v) => v.name),
  ];

  console.log(
    `Tracking ${trackedArtistNames.length} artists: ` +
    `${listenedNames.length} listened (playcount > ${minPlaycount}) + ${similarByName.size} similar.`
  );

  // Set DEBUG_ARTIST to trace one specific artist end-to-end through the
  // pipeline: is it tracked, did the crawl find it in any confirmed lineup,
  // and if so, at which filter did each match get dropped. This turns "why
  // isn't X showing up" from guesswork into a direct answer, permanently —
  // not a one-off patch for this run.
  const DEBUG_ARTIST = process.env.DEBUG_ARTIST ? normalizeArtistName(process.env.DEBUG_ARTIST) : null;
  if (DEBUG_ARTIST) {
    const listened = listenedNames.some((n) => normalizeArtistName(n) === DEBUG_ARTIST);
    const similar = [...similarByName.keys()].includes(DEBUG_ARTIST);
    console.log(
      `[debug] "${process.env.DEBUG_ARTIST}": tracked as listened=${listened}, tracked as similar=${similar}. ` +
      (listened || similar ? "Will be matched against the crawl." : "NOT tracked — the crawl will never look for it.")
    );
  }

  console.log(`Crawling Podiuminfo day agenda ${today} → ${lookaheadEnd}...`);

  // --- Crawl ---
  let events = [];
  let stats;
  try {
    const result = await discoverEvents({
      trackedArtistNames,
      startDate: today,
      endDate: lookaheadEnd,
      dayCacheEntries: DAY_CACHE.entries,
      concertCacheEntries: CONCERT_CACHE.entries,
      forceRefresh: FORCE_REFRESH,
      // Checkpoint caches every ~30 days of crawling so a crash doesn't
      // throw away all the work, without writing after every request.
      onProgress: async () => {
        await writeJsonAtomic(DAY_CACHE_PATH, DAY_CACHE);
        await writeJsonAtomic(CONCERT_CACHE_PATH, CONCERT_CACHE);
      },
    });
    events = result.events;
    stats = result.stats;

    if (DEBUG_ARTIST) {
      const hits = events.filter((e) => e.matchedTracked.some((a) => normalizeArtistName(a) === DEBUG_ARTIST));
      console.log(`[debug] Podiuminfo crawl confirmed ${hits.length} event(s) with "${process.env.DEBUG_ARTIST}" in the lineup:`);
      for (const e of hits) console.log(`    ${e.date} — ${e.venue}, ${e.city} (country=${e.country}, concertId=${e.concertId})`);
      if (hits.length === 0) {
        console.log(
          `    None found. Either the artist isn't tracked (see the line above), the venue/date isn't ` +
          `covered by Podiuminfo, or the day-page cache is stale for that date. FORCE_REFRESH_DAYS=true ` +
          `rules out the cache explanation.`
        );
      }
    }
  } catch (err) {
    console.error(`FAILED: crawl aborted — ${err.message}`);
    await writeJsonAtomic(DAY_CACHE_PATH, DAY_CACHE);
    await writeJsonAtomic(CONCERT_CACHE_PATH, CONCERT_CACHE);
    process.exit(1);
  }

  // --- Decide run status ---
  const missingFraction = stats.daysTotal ? stats.daysMissing / stats.daysTotal : 1;
  let status = listening.source === "snapshot" || !similarComplete ? "DEGRADED" : "SUCCESS";
  if (missingFraction > MAX_MISSING_DAY_FRACTION) {
    status = "FAILED";
  } else if (stats.daysMissing > 0 || stats.daysStale > 0 || stats.concertsFailed > 0) {
    status = "DEGRADED";
  }

  if (status === "FAILED") {
    console.error(
      `FAILED: ${stats.daysMissing}/${stats.daysTotal} days unavailable ` +
      `(${Math.round(missingFraction * 100)}% > ${Math.round(MAX_MISSING_DAY_FRACTION * 100)}% limit).`
    );
    console.error("Refusing to publish a partial crawl over known-good data. Caches saved; recommendations untouched.");
    await writeJsonAtomic(DAY_CACHE_PATH, DAY_CACHE);
    await writeJsonAtomic(CONCERT_CACHE_PATH, CONCERT_CACHE);
    process.exit(1);
  }

  // Festivals are an independent source: an outage must not erase a
  // previously discovered edition or stop ordinary concert discovery.
  let festivalStats;
  try {
    const watchedUrls=watchedFestivalUrls([...(HISTORY.dismissed||[]),...(PLANNED.concerts||[]),...(EXISTING_RECS.concerts||[])],today,lookaheadEnd);
    const festivals = await discoverFestivals({trackedArtistNames,startDate:today,endDate:lookaheadEnd,
      countries:[...new Set([...(CONFIG.location.searchCountries || []),...(CONFIG.location.highScoreSearchCountries || [])])],
      cache:FESTIVAL_CACHE,watchedUrls});
    events.push(...festivals.events);
    festivalStats=festivals.stats;
  } catch(error) {
    console.warn(`Festival discovery failed: ${error.message}`);
    festivalStats={failed:true};
  }
  await writeJsonAtomic(FESTIVAL_CACHE_PATH,FESTIVAL_CACHE);
  const festivalIncomplete=festivalStats.failed || festivalStats.monthsMissing || festivalStats.monthsStale || festivalStats.editionsFailed;
  if(festivalIncomplete)status="DEGRADED";
  console.log(`Festivalinfo: ${events.filter(e=>e.isFestival).length} matching editions; ${JSON.stringify(festivalStats)}`);

  // Independent, fixed-edition official sources: verify the organiser's
  // year/date evidence and published band links before using their lineup.
  // Keep historical Festivalinfo IDs so previous Pass/Going actions survive.
  let officialStats={sources:0,verified:0,reused:0,failed:0,published:0};
  try{
    const official=await discoverOfficialFestivals({
      trackedArtistNames,startDate:today,endDate:lookaheadEnd,
      countries:[...new Set([...(CONFIG.location.searchCountries||[]),
        ...(CONFIG.location.highScoreSearchCountries||[])])],
      cache:OFFICIAL_FESTIVAL_CACHE
    });
    officialStats=official.stats;
    const combined=mergeOfficialFestivalEvents(events,official.events,FESTIVAL_CACHE);
    events=combined.events;
    officialStats.merge=combined.stats;
  }catch(error){
    officialStats.failed++;
    console.warn('Official festival source unavailable:',error.message);
  }
  if(officialStats.failed)status="DEGRADED";
  await writeJsonAtomic(OFFICIAL_FESTIVAL_CACHE_PATH,OFFICIAL_FESTIVAL_CACHE);
  console.log('Official festivals:',JSON.stringify(officialStats));

  // --- Build recommendations: exactly one per concert id ---
  const excludedIds = new Set([...(HISTORY.dismissedIds || []), ...(HISTORY.plannedIds || [])]);
  const previousDismissals=new Map((HISTORY.dismissed||[]).map(d=>[d.id,d]));
  const plannedIds=new Set((HISTORY.plannedIds||[]));
  const previousById = new Map((EXISTING_RECS.concerts || []).map((c) => [c.id, c]));
  const previousBySourceId = new Map(
    (EXISTING_RECS.concerts || []).filter((c) => c.sourceId).map((c) => [`${c.source || "podiuminfo"}:${c.sourceId}`, c])
  );

  const nowIso = new Date().toISOString();
  let results = [];

  // Funnel counters — when the output is unexpectedly empty, these say
  // exactly which stage ate the events instead of leaving us guessing.
  const dropped = {
    outOfDateRange: 0,
    unknownCountryRejected: 0,
    alreadyInArchive: 0,
    previouslyHandled: 0,
    belowMinScore: 0,
    countryNotAllowed: 0,
  };

  for (const event of events) {
    const isDebugTarget = DEBUG_ARTIST && event.matchedTracked.some((a) => normalizeArtistName(a) === DEBUG_ARTIST);
    const trace = (reason) => { if (isDebugTarget) console.log(`[debug] ${event.date} ${event.venue}: dropped — ${reason}`); };

    if (!event.date || (event.endDate || event.date) < today || event.date > lookaheadEnd) { dropped.outOfDateRange++; trace("outside the lookahead window"); continue; }

    // Country rule: NL always; BE only for high scores. An UNKNOWN country
    // is not silently promoted to NL — it's only kept if unknowns are
    // explicitly allowed in config.
    if (event.country === null && !CONFIG.location.allowUnknownCountry) { dropped.unknownCountryRejected++; trace("country unknown and unknowns not allowed"); continue; }

    if (alreadyInArchive(event, ARCHIVE.concerts)) { dropped.alreadyInArchive++; trace("already in the archive"); continue; }
    const id = makeRecId(event.concertId, event.source);
    const previousDismissal=previousDismissals.get(id);
    const festivalUpdate=festivalLineupRevisit(event,previousDismissal,signalByName,minPlaycount);
    // Planning is always final until the user unplans. Dismissed festivals
    // may return only when their verified bill adds a newly liked artist.
    const isPlanned=plannedIds.has(id)||PLANNED.concerts.some(p=>p.recommendationId===id);
    if (isPlanned || (isExcluded(event, excludedIds) && !festivalUpdate)) { dropped.previouslyHandled++; trace("already dismissed or planned before"); continue; }
    const manualHandled = [...(HISTORY.dismissed || []), ...(PLANNED.concerts || [])].filter(c => c.manualSearch);
    if (!festivalUpdate && manualHandled.some(c => sameSearchConcert(c, { source: event.source || "podiuminfo", sourceId: event.concertId, artist: event.matchedTracked[0], lineup: event.lineup, date: event.date, venue: event.venue, city: event.city }))) { dropped.previouslyHandled++; continue; }

    const { displayArtist, match } = scoreEvent(event, signalByName, similarByName, CONFIG);
    if (isDebugTarget) console.log(`[debug] ${event.date} ${event.venue}: score ${match.score} (${match.matchedBy}) — ${match.reason}`);
    if (match.score < CONFIG.discovery.minScoreToShow) { dropped.belowMinScore++; trace(`score ${match.score} below minScoreToShow ${CONFIG.discovery.minScoreToShow}`); continue; }

    const highScoreThreshold = CONFIG.location.highScoreThreshold ?? Infinity;
    const allowedCountries =
      match.score >= highScoreThreshold
        ? CONFIG.location.highScoreSearchCountries || CONFIG.location.searchCountries
        : CONFIG.location.searchCountries;
    const relevantFestivalCountry=!!festivalUpdate && (CONFIG.location.highScoreSearchCountries||[]).includes(event.country);
    if (event.country !== null && !allowedCountries.includes(event.country) && !relevantFestivalCountry) { dropped.countryNotAllowed++; trace(`country ${event.country} not allowed at this score`); continue; }

    const prior = previousBySourceId.get(`${event.source || "podiuminfo"}:${event.concertId}`) || previousById.get(id);
    const revisit=festivalUpdate?{...festivalUpdate,detectedAt:sameFestivalUpdate(prior?.festivalUpdate,festivalUpdate)?prior.festivalUpdate.detectedAt:nowIso}:null;

    if (isDebugTarget) console.log(`[debug] ${event.date} ${event.venue}: PUBLISHED as ${id}`);

    results.push({
      id,
      source: event.source || "podiuminfo",
      sourceId: event.concertId,
      artist: event.isFestival ? event.festivalName : displayArtist,
      ...(event.isFestival ? {festivalName:event.festivalName,endDate:event.endDate} : {}),
      lineup: event.lineup,
      supportingArtists: event.isFestival ? [] : event.lineup.filter((n) => normalizeArtistName(n) !== normalizeArtistName(displayArtist)),
      matchedArtists: event.matchedTracked,
      date: event.date,
      time: null,
      venue: event.venue || "Unknown venue",
      city: event.city || "Unknown city",
      country: event.country || "??",
      isFestival: !!event.isFestival,
      image: event.image,
      ticketUrl: event.ticketUrl || null,
      sourceApis: event.sourceApis || [event.source || "podiuminfo"],
      ...(event.officialUrl?{officialUrl:event.officialUrl}:{}),
      sourceUrl: event.url,
      match,
      ...(revisit?{festivalUpdate:revisit}:{}),
      // discoveredAt is when we FIRST saw it — preserved across runs so
      // "new this week" stays meaningful. lastSeenAt is this crawl.
      discoveredAt: prior?.discoveredAt || nowIso,
      lastSeenAt: nowIso,
    });
  }

  if(festivalIncomplete) {
    for(const c of EXISTING_RECS.concerts || []) {
      if(c.source!=="festivalinfo" || (c.endDate || c.date)<today || c.date>lookaheadEnd || results.some(r=>r.id===c.id))continue;
      const cached=Object.values(FESTIVAL_CACHE.editions).find(e=>String(e.event.concertId)===String(c.sourceId));
      if(cached && (cached.event.cancelled || !cached.event.lineup.some(n=>isTrackedName(n,new Set(trackedArtistNames.map(normalizeArtistName))))))continue;
      if(excludedIds.has(c.id) || [...(PLANNED.concerts || []),...(HISTORY.dismissed || []),...(ARCHIVE.concerts || [])].some(x=>sameSearchConcert(x,c)))continue;
      results.push(c);
    }
  }
  // When expansion is unavailable, retain previously discovered similar-only recommendations
  // as unverified, without refreshing lastSeenAt or resurrecting handled events.
  if (!similarComplete) {
    for (const prior of EXISTING_RECS.concerts || []) {
      if (prior.match?.matchedBy !== "similar" || prior.manualSearch || !prior.date ||
          (prior.endDate || prior.date) < today || prior.date > lookaheadEnd ||
          results.some(r => r.id === prior.id || sameSearchConcert(r, prior)) ||
          excludedIds.has(prior.id) ||
          events.some(e => makeRecId(e.concertId, e.source) === prior.id) ||
          [...(HISTORY.dismissed || []), ...(PLANNED.concerts || []), ...(ARCHIVE.concerts || [])].some(c => sameSearchConcert(c, prior))) continue;
      const cached = prior.source === "festivalinfo" ? Object.values(FESTIVAL_CACHE.editions || {}).find(e => String(e.event?.concertId) === String(prior.sourceId))?.event : CONCERT_CACHE.entries[String(prior.sourceId)];
      if (cached?.cancelled) continue;
      results.push({...prior, discoveryStale: true});
    }
  }
  results = preserveManualConcerts(results, EXISTING_RECS.concerts || [], { today, history: HISTORY, archive: ARCHIVE.concerts });
  results.sort((a, b) => Number(!!b.manualSearch) - Number(!!a.manualSearch) || Number(!!b.festivalUpdate)-Number(!!a.festivalUpdate) || b.match.score - a.match.score || a.date.localeCompare(b.date));

  // --- Prune caches (never drop anything still referenced) ---
  const protectedConcertIds = new Set(results.map((r) => String(r.sourceId)));
  for (const id of [...(HISTORY.dismissedIds || []), ...(HISTORY.plannedIds || [])]) {
    const m = String(id).match(/^rec-podiuminfo-(\d+)$/);
    if (m) protectedConcertIds.add(m[1]);
  }
  for (const c of ARCHIVE.concerts || []) {
    if (c.sourceId) protectedConcertIds.add(String(c.sourceId));
  }
  pruneCaches({ today, lookaheadEnd, protectedConcertIds });

  // --- Publish ---
  const output = {
    $schema: "Listening Mirror Recommendations Schema v2",
    meta: {
      lastUpdated: nowIso,
      discoveryFetchedAt: nowIso,
      listening: {...listeningMeta, similarComplete},
      generatedBy: "discover-concerts.mjs",
      runStatus: status,
      crawl: stats,
      festivals: {...festivalStats,revisited:results.filter(r=>r.festivalUpdate).length,official:officialStats},
    },
    concerts: results,
  };

  await writeJsonAtomic(RECS_PATH, output);
  await writeJsonAtomic(DAY_CACHE_PATH, DAY_CACHE);
  await writeJsonAtomic(CONCERT_CACHE_PATH, CONCERT_CACHE);

  console.log(`${status}: wrote ${results.length} recommendations (one per concert).`);
  console.log(
    `Funnel: ${events.length} confirmed events → ` +
    `-${dropped.outOfDateRange} out of range, ` +
    `-${dropped.unknownCountryRejected} unknown country, ` +
    `-${dropped.alreadyInArchive} already attended, ` +
    `-${dropped.previouslyHandled} already dismissed/planned, ` +
    `-${dropped.belowMinScore} below min score, ` +
    `-${dropped.countryNotAllowed} country not allowed ` +
    `= ${results.length} published.`
  );
  console.log(
    `History holds ${(HISTORY.dismissedIds || []).length} dismissed and ` +
    `${(HISTORY.plannedIds || []).length} planned id(s).`
  );
  if (status === "DEGRADED") {
    console.warn(
      `DEGRADED — ${stats.daysStale} stale day(s), ${stats.daysMissing} missing day(s), ` +
      `${stats.concertsFailed} concert page(s) failed. Published anyway; results may be incomplete.`
    );
  }
}

main().catch((err) => {
  console.error("FAILED with unhandled error:", err);
  process.exit(1);
});
