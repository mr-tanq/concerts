// Neutral catalogue pilot. No owner data, recommendations, database, or file
// writes. The public day index supplies candidates; each own page verifies
// its event. A bounded request budget is intentionally reported as incomplete.
import * as cheerio from "cheerio";
import { usableConcertImageForArtists } from "../../js/concert-image-quality.js";
import { isTributeBilling } from "../../js/artist-lineup.js";
import { parseConcertPageTitle, parseConcertCountry } from "../sources/podiuminfo.mjs";
import { discoverFestivals } from "../sources/festivalinfo.mjs";
import { discoverOfficialFestivals } from "../sources/official-festivals.mjs";

const day = d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const HOUR=3600000;
const DAY=24*HOUR;

// Pilot policy: nearer events expire sooner. All scheduling uses public
// dates and neutral cache metadata only, never listening preferences.
export function neutralPodiumTTL(date,now) {
  const today=new Date(now).toISOString().slice(0,10);
  const ahead=Math.floor((Date.parse(date)-Date.parse(today))/DAY);
  if(ahead<7)return DAY;
  if(ahead<30)return 7*DAY;
  if(ahead<90)return 30*DAY;
  return 90*DAY;
}

function neutralCacheEntry(old,candidate,now) {
  const checked=Date.parse(old?.checkedAt);
  return old?.neutralVersion===1&&old.date===candidate.date&&old.url===candidate.url&&
    String(old.concertId)===candidate.id&&old.agendaTitle===candidate.agendaTitle&&
    (old.cancelled===true||(Array.isArray(old.lineup)&&old.lineup.length>0))&&
    Number.isFinite(checked)&&checked<=now ? old:null;
}

function retryState(old,candidate,now) {
  return old?.date===candidate.date&&old.url===candidate.url&&old.agendaTitle===candidate.agendaTitle&&
    Number.isSafeInteger(old.failures)&&old.failures>0&&old.failures<=6&&
    Number.isFinite(old.lastAttemptAt)&&old.lastAttemptAt<=now ? old:null;
}

function retryDelay(failures) { return Math.min(48,8*2**(failures-1))*HOUR; }

// Split the available budget between first checks and refreshes. Neither
// lane consumes the entire budget when both have eligible work (except a
// one-request budget, which prefers an overdue refresh).
function selectDue(missing,refresh,budget) {
  if(!budget)return [];
  const order=(a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id,"en",{numeric:true});
  missing.sort(order);
  refresh.sort((a,b)=>b.overdue-a.overdue||order(a,b));
  const refreshSlots=missing.length&&refresh.length?Math.max(1,Math.floor(budget*0.6)):budget;
  const r=refresh.slice(0,refreshSlots);
  const m=missing.slice(0,budget-r.length);
  return [...r,...m,...refresh.slice(r.length,r.length+budget-r.length-m.length)];
}
function safePodiumURL(href,id) {
  try {
    const u=new URL(href,"https://www.podiuminfo.nl");
    if(u.protocol==="https:" && ["www.podiuminfo.nl","podiuminfo.nl"].includes(u.hostname) &&
        !u.username && !u.password && !u.port && u.pathname.startsWith("/concert/"+id+"/"))
      return u.origin+u.pathname;
  } catch {}
  return null;
}
function safeHTTPS(value) {
  try {
    const u=new URL(value);
    return u.protocol==="https:" && !u.username && !u.password && !u.port ? u.href : null;
  } catch {return null;}
}
function validateWindow(startDate,endDate,now) {
  if(!day(startDate)||!day(endDate)||startDate>endDate||
      Date.parse(endDate)-Date.parse(startDate)>1097*86400000||!Number.isFinite(now))
    throw Error("invalid_window");
}
function normalizePublicEvent(e,source,countries,startDate,endDate,now,ttl) {
  const end=e.endDate||e.date;
  if(e.cancelled || isTributeBilling(e) || !day(e.date)||!day(end)||end<e.date||end<startDate||e.date>endDate||
      !countries.includes(e.country)||!Array.isArray(e.lineup)||!e.lineup.length||
      e.lineup.some(n=>typeof n!=="string"||!n.trim())||!e.venue||!e.city||
      !e.concertId||!safeHTTPS(e.url))return null;
  const checkedAt=typeof e.checkedAt==="number"?e.checkedAt:Date.parse(e.checkedAt);
  if(!Number.isFinite(checkedAt)||checkedAt>now)return null;
  // Closed projection: no affinity, match, recommendation or user fields.
  return {source,sourceId:String(e.concertId),date:e.date,endDate:end,
    venue:e.venue,city:e.city,country:e.country,lineup:[...new Set(e.lineup)],
    festivalName:e.festivalName||null,isFestival:!!e.isFestival,
    sourceUrl:safeHTTPS(e.url),image:source==='podiuminfo'?usableConcertImageForArtists(safeHTTPS(e.image),e.lineup):safeHTTPS(e.image),ticketUrl:safeHTTPS(e.ticketUrl),
    checkedAt:new Date(checkedAt).toISOString(),stale:now-checkedAt>=ttl};
}

export async function collectNeutralPodium({dayCacheEntries={},details={},attempts={},startDate,endDate,
    countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,fetcher}) {
  validateWindow(startDate,endDate,now);
  if(!Number.isSafeInteger(maxDetailRequests)||maxDetailRequests<0||maxDetailRequests>2000||
      typeof fetcher!=="function")throw Error("invalid_budget");
  const stats={days:0,missingDays:0,staleDays:0,candidates:0,requests:0,deferred:0,
    failed:0,reused:0,conflicts:0,rejected:0,backoff:0,firstChecks:0,refreshes:0,dateChanged:0,cancelled:0,unverified:0,staleDetails:0,budgetDeferred:0};
  const pool=new Map(),conflicts=new Set(),updated={},nextAttempts={};
  for(let t=Date.parse(startDate);t<=Date.parse(endDate);t+=86400000) {
    stats.days++;
    const date=new Date(t).toISOString().slice(0,10),entry=dayCacheEntries[date];
    if(!Array.isArray(entry?.candidates)){stats.missingDays++;continue;}
    const checked=Date.parse(entry.checkedAt);
    if(!Number.isFinite(checked)||checked>now||now-checked>=20*HOUR)stats.staleDays++;
    for(const row of entry.candidates) {
      const id=String(row?.concertId??"");
      if(!/^\d+$/.test(id)||conflicts.has(id))continue;
      const url=safePodiumURL(row.href,id);
      if(!url){stats.rejected++;continue;}
      const agendaTitle=typeof row.rawTitle==="string"?row.rawTitle:Array.isArray(row.lineup)?row.lineup.join(" + "):"";
      const old=pool.get(id);
      if(old&&(old.date!==date||old.url!==url||old.agendaTitle!==agendaTitle)){pool.delete(id);conflicts.add(id);stats.conflicts++;continue;}
      pool.set(id,{id,date,url,agendaTitle});
    }
  }
  stats.candidates=pool.size;
  const events=[],missing=[],refresh=[],work=new Map();
  for(const candidate of pool.values()) {
    const {id,date}=candidate;
    const old=neutralCacheEntry(details[id],candidate,now);
    const retry=retryState(attempts[id],candidate,now);
    const ttl=neutralPodiumTTL(date,now);
    work.set(id,{...candidate,event:old,ttl,retry});
    if(retry)nextAttempts[id]={date:candidate.date,url:candidate.url,agendaTitle:candidate.agendaTitle,failures:retry.failures,lastAttemptAt:retry.lastAttemptAt};
    if(old&&now-Date.parse(old.checkedAt)<ttl){stats.reused++;continue;}
    if(retry&&now-retry.lastAttemptAt<retryDelay(retry.failures)){stats.backoff++;continue;}
    if(old)refresh.push({...candidate,overdue:(now-Date.parse(old.checkedAt))/ttl});
    else missing.push(candidate);
  }
  const selected=selectDue(missing,refresh,maxDetailRequests);
  stats.deferred=missing.length+refresh.length-selected.length;
  for(const {id,date,url,agendaTitle} of selected) {
    const state=work.get(id);
    stats.requests++;
    if(state.event)stats.refreshes++;else stats.firstChecks++;
    try {
      const html=await fetcher(url);
      const heading=cheerio.load(html)("h1").first().text();
      if(/afgelast|geannuleerd|cancelled|canceled/i.test(heading)){
        state.event={concertId:id,date,url,agendaTitle,cancelled:true,checkedAt:new Date(now).toISOString(),neutralVersion:1};
        delete nextAttempts[id];continue;
      }
      const parsed=parseConcertPageTitle(html,null);
      if(!parsed)throw Error("unverified_detail");
      if(parsed.date!==date){
        // An authoritative page contradicts the agenda date. Do not
        // continue presenting the old verified date as a stale event.
        state.event=null;stats.dateChanged++;throw Error("date_changed");
      }
      state.event={...parsed,concertId:id,url,agendaTitle,checkedAt:new Date(now).toISOString(),
        country:parseConcertCountry(html,parsed),neutralVersion:1};
      delete nextAttempts[id];
    }catch(error){
      if(error?.message==="source_budget"){stats.budgetDeferred++;stats.deferred++;stats.requests--;if(state.event)stats.refreshes--;else stats.firstChecks--;continue;}
      stats.failed++;
      nextAttempts[id]={date,url,agendaTitle,lastAttemptAt:now,failures:Math.min(6,(state.retry?.failures||0)+1)};
    }
  }
  for(const [id,{event,ttl}] of work) {
    if(!event){stats.unverified++;continue;}
    updated[id]=event;
    if(now-Date.parse(event.checkedAt)>=ttl)stats.staleDetails++;
    if(event.cancelled){stats.cancelled++;continue;}
    const publicEvent=normalizePublicEvent(event,"podiuminfo",countries,startDate,endDate,now,ttl);
    if(publicEvent)events.push(publicEvent);else stats.rejected++;
  }
  return {events,details:updated,attempts:nextAttempts,stats};
}

// No personalized filters or watched-festival lists cross this interface.
// The caller supplies independent neutral caches and controlled fetchers.
// Cross-source deduplication and cancellation rechecks are separate gates.
export async function collectNeutralCatalogue({dayCacheEntries,details,attempts,festivalCache={},officialCache={},
    startDate,endDate,countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,
    podiumFetcher,festivalFetcher,officialFetcher,pause,deadline,forceRefresh=false}) {
  validateWindow(startDate,endDate,now);
  // Reserve the first detail requests for the smaller independent sources;
  // a large Podiuminfo backlog cannot consume their entire runtime budget.
  const festival=await discoverFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:festivalCache,now,fetcher:festivalFetcher,pause,deadline,forceRefresh});
  const official=await discoverOfficialFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:officialCache,now,fetcher:officialFetcher,pause,forceRefresh});
  const podium=await collectNeutralPodium({dayCacheEntries,details,attempts,startDate,endDate,countries,now,
    maxDetailRequests,fetcher:podiumFetcher});
  const festivals=festival.events.map(e=>normalizePublicEvent(e,"festivalinfo",countries,startDate,endDate,now,20*HOUR)).filter(Boolean);
  const officials=official.events.map(e=>normalizePublicEvent(e,"officialfestival",countries,startDate,endDate,now,18*HOUR)).filter(Boolean);
  const events=[...podium.events,...festivals,...officials].sort((a,b)=>a.date.localeCompare(b.date)||
    a.source.localeCompare(b.source)||a.sourceId.localeCompare(b.sourceId));
  return {version:1,generatedAt:new Date(now).toISOString(),startDate,endDate,events,
    coverage:{podiuminfo:podium.stats,festivalinfo:festival.stats,officialfestival:official.stats},
    neutralDetails:podium.details,neutralAttempts:podium.attempts};
}
