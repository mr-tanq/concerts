// sources/podiuminfo.mjs
//
// ARCHITECTURE (unchanged since the 24 July 2026 Podiuminfo relaunch):
//   Phase 1 — crawl per-DAY agenda pages (/concertagenda/YYYY/MM/DD/) to
//             find candidate concert ids. Free-text search (?input_zoek=)
//             is dead: the server ignores it and returns the generic
//             agenda, so it can never be trusted again.
//   Phase 2 — fetch each candidate concert's OWN page and parse its
//             <title> for the authoritative lineup/venue/city/date.
//
// Correctness rules that must not regress:
//   - the day-listing is only a coarse pre-filter; the concert page is the
//     single source of truth for date/venue/city/lineup
//   - artist matching is EXACT (normalized), never substring/fuzzy
//   - the Podiuminfo concert id is the canonical identity for dedup
//   - supporting artists are preserved
//
// Resilience rules:
//   - a failed day request is NEVER treated as "no concerts that day".
//     If we hold a cached entry we serve it and flag it stale; if we hold
//     nothing we report the day as missing so the caller can decide
//     whether the crawl is still publishable.
//   - transient failures (timeouts, 429, 5xx) get bounded retries with
//     exponential backoff + jitter, and are never written to cache.

import * as cheerio from "cheerio";
import { isTributeBilling } from "../../js/artist-lineup.js";
import {podiuminfoArtistImage,usableConcertImageForArtists} from "../../js/concert-image-quality.js";

const MONTHS = {
  januari: "01", februari: "02", maart: "03", april: "04", mei: "05", juni: "06",
  juli: "07", augustus: "08", september: "09", oktober: "10", november: "11", december: "12",
};

// ---------- Shared artist-name normalization ----------
// One function, used everywhere (tracked sets, agenda pre-filter,
// authoritative confirmation, scoring lookups, archive matching) so that
// two places can never disagree about whether two names are "the same".
export function normalizeArtistName(name) {
  return (name || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")   // strip diacritics (Sólstafir -> solstafir)
    .replace(/\s+/g, " ")
    .trim();
}

export function isArtistMatch(a, b) {
  return normalizeArtistName(a) === normalizeArtistName(b);
}

// Podiuminfo and other sources don't always agree on hyphens vs spaces in
// band names — its own day-agenda listing renders "Kal-El" as "Kal El",
// confirmed directly against a live page. A plain normalized-string
// compare alone misses an artist that IS correctly tracked, purely because
// of a hyphen. This folds hyphens to spaces on both sides before comparing
// as a fallback — still exact matching against a slightly wider notion of
// "the same string", never fuzzy/substring matching. Kept as a separate
// helper (not baked into normalizeArtistName) because that function is
// also used for city names, several of which are only correct WITH their
// hyphen (Sint-Niklaas, Heist-op-den-Berg) — folding there would break
// country detection instead of fixing artist matching.
function foldHyphens(s) {
  return s.replace(/[-\u2010-\u2015]/g, " ").replace(/\s+/g, " ").trim();
}

export function isTrackedName(name, trackedSet) {
  const norm = normalizeArtistName(name);
  if (trackedSet.has(norm)) return true;
  // No early exit based on whether `name` itself contains a hyphen: the
  // hyphen may just as easily live on the TRACKED side (Last.fm's "Kal-El"
  // vs Podiuminfo's "Kal El"), so both directions have to go through the
  // same fold before comparing.
  const folded = foldHyphens(norm);
  for (const t of trackedSet) {
    if (foldHyphens(t) === folded) return true;
  }
  return false;
}

// ---------- Lineup parsing ----------
// Conservative on purpose. We split on " + " and " • " (always surrounded
// by whitespace on a real bill) but NEVER on "/" — that character appears
// inside legitimate names like AC/DC and "SPOT / De Oosterpoort".
// If the whole title exactly matches something we already track, we don't
// split at all: a tracked name is stronger evidence than any separator.
export function splitLineup(rawTitle, trackedSet = null) {
  const cleaned = (rawTitle || "").replace(/^Concert\s+/i, "").trim();
  if (!cleaned) return [];

  if (trackedSet && isTrackedName(cleaned, trackedSet)) {
    return [cleaned];
  }

  const parts = cleaned
    .split(/\s+[+•]\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const lineup = parts.length ? parts : [cleaned];
  if (!trackedSet) return lineup;

  // Podiuminfo sometimes appends a tour subtitle after a dash, e.g.
  // "Puscifer - The Normal Isn't Tour" — confirmed directly against a live
  // page. Untouched, that whole string never matches the tracked artist
  // "Puscifer" and the concert silently never enters the crawl. Strip the
  // suffix ONLY when the part before the dash exactly matches a tracked
  // artist — this is precise, evidence-based matching, not a fuzzy guess:
  // an untracked bill with a dash in its title is left completely alone.
  return lineup.map((name) => {
    if (isTrackedName(name, trackedSet)) return name;
    const dashIdx = name.search(/\s+[-\u2013\u2014]\s+/);
    if (dashIdx === -1) return name;
    const before = name.slice(0, dashIdx).trim();
    return isTrackedName(before, trackedSet) ? before : name;
  });
}

// ---------- Throttled fetching with bounded retries ----------

const MIN_GAP_MS = 1200;
const REQUEST_TIMEOUT_MS = 12000;
const MAX_ATTEMPTS = 4;
let lastRequestAt = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function backoffWithJitter(attempt, baseMs = 2000) {
  const exp = baseMs * 2 ** attempt;
  return Math.round(exp * (0.7 + Math.random() * 0.6)); // ±30% jitter
}

function parseRetryAfter(headerValue) {
  if (!headerValue) return null;
  const asSeconds = Number(headerValue);
  if (Number.isFinite(asSeconds) && asSeconds > 0) return asSeconds * 1000;
  const asDate = Date.parse(headerValue); // HTTP-date form
  if (!Number.isNaN(asDate)) {
    const delta = asDate - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}

// Concurrency stays at 1 by design. We measured 4 and 6 in production and
// both produced a near-total 429 storm: Podiuminfo rate-limits concurrent
// connections, not just request frequency.
async function throttledFetch(url) {
  const wait = lastRequestAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (listening-mirror discovery bot; personal use)" },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

async function fetchPage(url) {
  let lastError;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const res = await throttledFetch(url);
      if (res.ok) return res.text();

      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_ATTEMPTS - 1) {
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
        const delay = retryAfter ?? backoffWithJitter(attempt, res.status === 429 ? 3000 : 1500);
        console.warn(`Podiuminfo ${res.status}, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS}) — ${url}`);
        await sleep(delay);
        continue;
      }
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
      const transient = err.name === "AbortError" || err.name === "TypeError" || /HTTP 5|HTTP 429|fetch failed|network/i.test(err.message);
      if (transient && attempt < MAX_ATTEMPTS - 1) {
        const delay = backoffWithJitter(attempt, 1500);
        console.warn(`Podiuminfo request failed (${err.message}), retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_ATTEMPTS}) — ${url}`);
        await sleep(delay);
        continue;
      }
      break;
    }
  }
  throw new Error(`Podiuminfo request failed after ${MAX_ATTEMPTS} attempts: ${lastError?.message || "unknown"} — ${url}`);
}

// ---------- Day agenda pages (candidate discovery) ----------

function buildDayUrl(dateStr) {
  const [year, month, day] = dateStr.split("-");
  return `https://www.podiuminfo.nl/concertagenda/${year}/${month}/${day}/`;
}

function findCandidatesOnDayPage(html) {
  const $ = cheerio.load(html);
  const candidates = new Map(); // concertId -> { href, rawTitle }

  $('a[href*="/concert/"]').each((_, node) => {
    const $a = $(node);
    const href = $a.attr("href") || "";
    const m = href.match(/\/concert\/(\d+)\//);
    if (!m) return;
    const concertId = m[1];

    const titleAttr = $a.attr("title") || "";
    const tm = titleAttr.match(/^Concert\s+(.+?)\s+in\s+/i);
    if (!tm) return;

    if (!candidates.has(concertId)) {
      candidates.set(concertId, { href, rawTitle: tm[1] });
    }
  });

  return candidates;
}

const DAY_CACHE_MAX_AGE_MS = 20 * 60 * 60 * 1000; // 20 hours

function candidatesFromCacheEntry(entry) {
  const map = new Map();
  for (const c of entry.candidates || []) {
    map.set(c.concertId, { href: c.href, rawTitle: c.rawTitle ?? (Array.isArray(c.lineup) ? c.lineup.join(" + ") : "") });
  }
  return map;
}

/**
 * Fetch one day's candidates, honouring the cache and degrading safely.
 * Returns { candidates, status } where status is "fresh" | "cached" |
 * "stale" (served from an old entry because refresh failed) | "missing"
 * (refresh failed and we hold nothing — the day is UNKNOWN, not empty).
 *
 * forceRefresh bypasses the freshness check but never discards the old
 * entry up-front: the cached value is only replaced after a successful
 * fetch, so a failing force-refresh leaves us no worse off than before.
 */
async function getDayCandidates(dateStr, dayCacheEntries, { forceRefresh = false } = {}) {
  const cached = dayCacheEntries[dateStr];
  const cachedIsUsable = cached && Array.isArray(cached.candidates);
  const isFresh = cachedIsUsable && Date.now() - new Date(cached.checkedAt).getTime() < DAY_CACHE_MAX_AGE_MS;

  if (cachedIsUsable && isFresh && !forceRefresh) {
    return { candidates: candidatesFromCacheEntry(cached), status: "cached" };
  }

  try {
    const html = await fetchPage(buildDayUrl(dateStr));
    const candidates = findCandidatesOnDayPage(html);
    dayCacheEntries[dateStr] = {
      checkedAt: new Date().toISOString(),
      candidates: [...candidates.entries()].map(([concertId, v]) => ({
        concertId,
        href: v.href,
        rawTitle: v.rawTitle,
      })),
    };
    return { candidates, status: "fresh" };
  } catch (err) {
    if (cachedIsUsable) {
      console.warn(`Day ${dateStr} refresh failed (${err.message}) — serving stale cache.`);
      return { candidates: candidatesFromCacheEntry(cached), status: "stale" };
    }
    console.warn(`Day ${dateStr} failed and no cache available (${err.message}) — day treated as UNKNOWN, not empty.`);
    return { candidates: new Map(), status: "missing" };
  }
}

// Public neutral day-index refresh, independent of the legacy taste crawler.
// An empty response is accepted only with explicit evidence that this is the
// requested agenda day; challenge/redirect pages must not erase a good cache.
export async function refreshPodiumDayIndex({entries={},startDate,endDate,fetcher,clock=Date.now}){
 const start=Date.parse(startDate),end=Date.parse(endDate);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>end||end-start>1097*86400000||typeof fetcher!=="function")throw Error("invalid_index_window");
 const next={},stats={days:0,fresh:0,stale:0,missing:0,deferred:0,failed:0};
 for(let t=start;t<=end;t+=86400000){
   const date=new Date(t).toISOString().slice(0,10),old=entries[date],url=buildDayUrl(date);
   stats.days++;
   try{
     const html=await fetcher(url);
     const $=cheerio.load(html),candidates=findCandidatesOnDayPage(html);
     const canonical=$('link[rel="canonical"]').first().attr("href");
     const pathOf=h=>{if(typeof h!=="string"||!h.trim())return null;try{const u=new URL(h,url);return ["www.podiuminfo.nl","podiuminfo.nl"].includes(u.hostname)?u.pathname.replace(/\/$/,""):null;}catch{return null;}};
     const expected=pathOf(url);
     const previous=pathOf(buildDayUrl(new Date(t-86400000).toISOString().slice(0,10)));
     const following=pathOf(buildDayUrl(new Date(t+86400000).toISOString().slice(0,10)));
     const links=new Set($('a[href]').map((_,n)=>pathOf($(n).attr("href"))).get());
     const canonicalPath=pathOf(canonical);
     const dated=canonicalPath===expected||(links.has(previous)&&links.has(following));
     if(canonicalPath?.startsWith("/concertagenda/")&&canonicalPath!==expected&&!dated)throw Error("wrong_agenda_day");
     if(!candidates.size&&!dated)throw Error("unverified_empty_day");
     next[date]={checkedAt:new Date(clock()).toISOString(),candidates:[...candidates].map(([concertId,v])=>({concertId,href:v.href,rawTitle:v.rawTitle}))};
     stats.fresh++;
   }catch(error){
     if(error?.message==="source_budget")stats.deferred++;else stats.failed++;
     if(Array.isArray(old?.candidates)){next[date]=old;stats.stale++;}else stats.missing++;
   }
 }
 return {entries:next,stats};
}

// ---------- Individual concert pages (authoritative data) ----------

// Expected <title>: "Concert {Artist(s)} in {Venue}, {City} op [weekday] {day} {month} {year}"
// The weekday is optional — the real <title> usually omits it even though
// the meta-description includes it.
export function parseConcertPageTitle(html, trackedSet) {
  const $ = cheerio.load(html);
  const titleText = ($("head title").first().text() || $("title").first().text() || "").trim();

  const m = titleText.match(
    /^Concert\s+(.+?)\s+in\s+(.+?)\s+op\s+(?:\S+\s+)?(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(\d{4})/i
  );
  if (!m) return null;

  const [, lineupRaw, venueCityRaw, day, monthName, year] = m;

  // "TivoliVredenburg, Utrecht" — split on the LAST comma, since a venue
  // name could itself contain one.
  const lastComma = venueCityRaw.lastIndexOf(",");
  let venue = venueCityRaw.trim();
  let city = null;
  if (lastComma !== -1) {
    venue = venueCityRaw.slice(0, lastComma).trim();
    city = venueCityRaw.slice(lastComma + 1).trim();
  }

  const date = `${year}-${MONTHS[monthName.toLowerCase()]}-${day.padStart(2, "0")}`;
  const ticketHref = $('a[href*="/ticket/"]').first().attr("href") || null;

  const lineup = splitLineup(lineupRaw.trim(), trackedSet);
  return {
    lineup,
    venue,
    city,
    date,
    image: extractArtistImage($, html, lineup),
    ticketUrl: ticketHref ? (ticketHref.startsWith("http") ? ticketHref : `https://www.podiuminfo.nl${ticketHref}`) : null,
    parserVersion: CONCERT_PARSER_VERSION,
  };
}

// Podiuminfo concert pages carry NO og:image — verified directly against a
// live page. The artist photo does exist though, in a couple of places:
// an <img> inside the artist link, and a markerimage= parameter on the
// embedded map. We try both, then other artist URLs in the markup, but
// only when the portrait filename identifies a billed artist. Note these are small (the ~100px "100_NAME_1.jpg" variant), so
// they're deliberately used as a blurred backdrop rather than sharp art.
export function extractArtistImage($,html,lineup=[]) {
  const match=raw=>usableConcertImageForArtists(podiuminfoArtistImage(raw),lineup);
  // Links to actual artists are the only trusted image evidence. The
  // embedded map's generic Podiuminfo marker used to be mistaken for an
  // artist portrait (the giant blue circular site logo in Going).
  let photo=null;
  $('a[href*="/artist/"] img').each((_,n)=>{
    if(photo)return;
    const src=$(n).attr('data-src')||$(n).attr('src');
    if(!src)return;
    try{photo=match(new URL(src,'https://www.podiuminfo.nl').href);}catch{}
  });
  if(photo)return photo;
  const marker=html.match(/markerimage=(https?:\/\/[^&"'\s]+\.(?:jpg|jpeg|png|webp))/i);
  if(marker)photo=match(marker[1]);
  if(photo)return photo;
  const all=html.match(/https?:\/\/[^"'\s)]*\/img\/artist\/\d+\/[^"'\s)]+\.(?:jpg|jpeg|png|webp)/gi)||[];
  return all.map(match).find(Boolean)||null;
}

// Bumping this invalidates cached concert details so a parser improvement
// actually reaches existing entries instead of being masked by the cache.
// v2 added artist-image extraction.
const CONCERT_PARSER_VERSION = 3;
const CONCERT_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ---------- Country detection ----------
// Podiuminfo's agenda covers NL *and* BE; nothing in the page title says
// which, only the city does. We keep an explicit list of Belgian cities
// seen in real data and return null (UNKNOWN) for anything unrecognised —
// deliberately NOT defaulting to NL, so the caller can decide rather than
// silently mislabelling a Belgian show as Dutch.
const BELGIAN_CITIES = new Set([
  "brussel", "brussels", "bruxelles", "antwerpen", "gent", "brugge", "leuven",
  "hasselt", "turnhout", "liege", "luik", "charleroi", "mechelen", "kortrijk",
  "oostende", "namur", "namen", "mons", "bergen", "ieper", "aalst", "roeselare",
  "sint-niklaas", "genk", "seraing", "deurne", "gentbrugge", "diest", "lier",
  "geel", "vilvoorde", "waregem", "kontich", "dendermonde", "beringen",
  "sint-truiden", "tienen", "wevelgem", "eeklo", "ronse", "lokeren", "peer",
  "zottegem", "boom", "heist-op-den-berg", "wetteren", "izegem", "menen",
  "tongeren", "geraardsbergen", "vosselaar", "opwijk", "temse", "lommel",
]);

const DUTCH_CITIES = new Set([
  "amsterdam", "rotterdam", "utrecht", "den haag", "eindhoven", "groningen",
  "tilburg", "nijmegen", "haarlem", "arnhem", "enschede", "apeldoorn",
  "amersfoort", "zwolle", "breda", "maastricht", "leiden", "dordrecht",
  "deventer", "alkmaar", "delft", "helmond", "hilversum", "heerlen", "venlo",
  "leeuwarden", "purmerend", "zaandam", "almere", "lelystad", "hengelo",
  "sittard", "roermond", "vlissingen", "middelburg", "assen", "emmen",
  "hoorn", "gouda", "zoetermeer", "ede", "oss", "schiedam", "spijkenisse",
  "nieuwegein", "veenendaal", "doetinchem", "kerkrade", "weert", "uden",
  "bergen op zoom", "roosendaal", "terneuzen", "goes", "drachten", "sneek",
  "heerenveen", "meppel", "steenwijk", "winterswijk", "zutphen", "harderwijk",
]);

export function detectCountry(city) {
  const key = normalizeArtistName(city); // same normalization is fine for city names
  if (!key) return null;
  if (BELGIAN_CITIES.has(key)) return "BE";
  if (DUTCH_CITIES.has(key)) return "NL";
  return null; // UNKNOWN — caller decides
}

// The search must also cover small Dutch towns outside the city list.
// Use this concert's own Event address; unrelated events and organisation
// metadata cannot decide the country. Never default an unknown place to NL.
export function parseConcertCountry(html, concert) {
  const $ = cheerio.load(html), countries = [];
  const visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    if ([value['@type']].flat().some(t=>['Event','MusicEvent'].includes(t)) && String(value.startDate || '').slice(0,10) === concert.date) {
      for (const location of [value.location].flat().filter(Boolean)) {
        if (normalizeArtistName(location.name) !== normalizeArtistName(concert.venue) ||
          normalizeArtistName(location.address?.addressLocality) !== normalizeArtistName(concert.city)) continue;
        const raw = location.address?.addressCountry;
        if (!raw) continue;
        const name = typeof raw === 'object' ? raw.name : raw;
        const code = /^(NL|Netherlands|Nederland)$/i.test(name) ? 'NL' :
          /^(BE|Belgium|België|Belgique)$/i.test(name) ? 'BE' : /^[A-Z]{2}$/i.test(name) ? name.toUpperCase() : null;
        countries.push(code);
      }
    }
    for (const key of ['@graph','itemListElement','item','subEvent']) if (value[key]) visit(value[key]);
  };
  $('script[type="application/ld+json"]').each((_,n)=>{try{visit(JSON.parse($(n).text()));}catch{}});
  return countries.length ? ([...new Set(countries)].length === 1 ? countries[0] : null) : detectCountry(concert.city);
}

// ---------- Discovery ----------

/**
 * Crawls every day in [startDate, endDate] and returns ONE entry per
 * Podiuminfo concert id whose authoritative lineup contains at least one
 * tracked artist.
 *
 * Returns { events, stats } — stats lets the caller judge whether the
 * crawl was complete enough to publish.
 */
// Manual search uses the complete day catalogue, including untracked artists.
// Always re-open a selected candidate's own page; a cached title is not proof.
export async function searchCachedArtist({ artist, startDate, endDate, dayCacheEntries, fetcher = fetchPage, deadline = Infinity }) {
  const trackedSet = new Set([normalizeArtistName(artist)]), candidates = new Map();
  let coveredDays = 0, failures = 0;
  for (const [date, entry] of Object.entries(dayCacheEntries || {})) {
    if (date < startDate || date > endDate || !Array.isArray(entry.candidates)) continue;
    coveredDays++;
    for (const c of entry.candidates) if (splitLineup(c.rawTitle, trackedSet).some(n => isTrackedName(n, trackedSet))) candidates.set(String(c.concertId), c.href);
  }
  const events = []; let truncated = candidates.size > 40;
  for (const [concertId, href] of [...candidates].slice(0, 40)) {
    if (Date.now() > deadline - 32000) { truncated = true; break; }
    try {
      const url = new URL(href, 'https://www.podiuminfo.nl');
      if (url.protocol !== 'https:' || !['podiuminfo.nl', 'www.podiuminfo.nl'].includes(url.hostname) || !/^\/concert\/\d+\//.test(url.pathname)) continue;
      const html = await fetcher(url.href), parsed = parseConcertPageTitle(html, trackedSet);
      const heading = cheerio.load(html)('h1').first().text();
      if (/afgelast|geannuleerd|cancelled|canceled/i.test(heading)) continue;
      if (!parsed || !parsed.lineup.some(n => isTrackedName(n, trackedSet))) { failures++; continue; }
      if (isTributeBilling(parsed) || parsed.date < startDate || parsed.date > endDate) continue;
      events.push({ concertId, url: url.href, ...parsed, matchedTracked: parsed.lineup.filter(n => isTrackedName(n, trackedSet)), country: parseConcertCountry(html,parsed) });
    } catch { failures++; }
  }
  return { events, coveredDays, failures, truncated };
}

export async function discoverEvents({
  trackedArtistNames,
  startDate,
  endDate,
  dayCacheEntries,
  concertCacheEntries,
  forceRefresh = false,
  onProgress = null,
}) {
  const trackedSet = new Set(trackedArtistNames.map(normalizeArtistName));
  const toOpen = new Map(); // concertId -> href

  const stats = { daysTotal: 0, daysFresh: 0, daysCached: 0, daysStale: 0, daysMissing: 0, concertsFailed: 0, concertsOpened: 0 };

  const cursor = new Date(startDate + "T00:00:00Z");
  const end = new Date(endDate + "T00:00:00Z");

  while (cursor <= end) {
    const dateStr = cursor.toISOString().slice(0, 10);
    stats.daysTotal++;

    const { candidates, status } = await getDayCandidates(dateStr, dayCacheEntries, { forceRefresh });
    if (status === "fresh") stats.daysFresh++;
    else if (status === "cached") stats.daysCached++;
    else if (status === "stale") stats.daysStale++;
    else stats.daysMissing++;

    for (const [concertId, { href, rawTitle }] of candidates.entries()) {
      const coarseLineup = splitLineup(rawTitle, trackedSet);
      const relevant = coarseLineup.some((name) => isTrackedName(name, trackedSet));
      if (relevant && !toOpen.has(concertId)) toOpen.set(concertId, href);
    }

    if (onProgress && stats.daysTotal % 30 === 0) await onProgress(stats);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  console.log(
    `Day crawl: ${stats.daysTotal} days (${stats.daysFresh} fresh, ${stats.daysCached} cached, ` +
    `${stats.daysStale} stale, ${stats.daysMissing} missing) → ${toOpen.size} candidate concerts.`
  );

  let rejectedByLineup = 0;
  const events = [];
  for (const [concertId, href] of toOpen.entries()) {
    const cached = concertCacheEntries[concertId];
    const cacheUsable = cached && Array.isArray(cached.lineup) && cached.date &&
      cached.parserVersion === CONCERT_PARSER_VERSION;
    let parsed;

    if (cacheUsable && Date.now() - new Date(cached.cachedAt).getTime() < CONCERT_CACHE_MAX_AGE_MS) {
      parsed = cached;
    } else {
      const url = href.startsWith("http") ? href : `https://www.podiuminfo.nl${href}`;
      try {
        const html = await fetchPage(url);
        parsed = parseConcertPageTitle(html, trackedSet);
        if (!parsed) {
          const $ = cheerio.load(html);
          const rawTitle = ($("head title").first().text() || "(no title)").trim();
          console.warn(`Unparseable concert page ${url} — title was: "${rawTitle}"`);
          stats.concertsFailed++;
          continue;
        }
        parsed.url = url;
        parsed.cachedAt = new Date().toISOString();
        concertCacheEntries[concertId] = parsed;
        stats.concertsOpened++;
      } catch (err) {
        // Transient failure: fall back to whatever we already hold rather
        // than dropping a concert we know exists.
        if (cacheUsable) {
          console.warn(`Concert ${concertId} refresh failed (${err.message}) — using stale detail.`);
          parsed = cached;
        } else {
          console.warn(`Concert ${concertId} failed and no cache (${err.message}) — skipped.`);
          stats.concertsFailed++;
          continue;
        }
      }
    }

    if (isTributeBilling(parsed)) continue;
    const matchedTracked = parsed.lineup.filter((name) => isTrackedName(name, trackedSet));
    if (matchedTracked.length === 0) {
      // The coarse day-page title said this was relevant but the
      // authoritative lineup disagrees. A handful is normal; a flood means
      // the two stages are reading names differently (e.g. a stale cache
      // written by an older parser).
      if (rejectedByLineup < 5) {
        console.warn(`Rejected ${concertId}: authoritative lineup [${parsed.lineup.join(" | ")}] has no tracked artist.`);
      }
      rejectedByLineup++;
      continue;
    }

    events.push({
      concertId,
      url: parsed.url,
      lineup: parsed.lineup,
      matchedTracked,
      venue: parsed.venue,
      city: parsed.city,
      country: detectCountry(parsed.city),
      date: parsed.date,
      image: usableConcertImageForArtists(parsed.image,parsed.lineup),
      ticketUrl: parsed.ticketUrl || null,
    });
  }

  console.log(
    `Confirmed ${events.length} events from ${toOpen.size} candidates ` +
    `(${rejectedByLineup} rejected on authoritative lineup, ${stats.concertsFailed} unreadable).`
  );
  stats.rejectedByLineup = rejectedByLineup;

  return { events, stats };
}
