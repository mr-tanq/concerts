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

// Three lanes share one request budget (owner decision, 18 December 2026):
//  - fresh: never verified and first seen in the public day index after the
//    first-seen record began (a new announcement), whatever its concert date.
//    It stays fresh until verified: waiting never demotes it;
//  - refresh: known concerts due again (nearer events expire sooner);
//  - backlog: never verified, already listed when the record began.
// Pass 1 guarantees each lane with work a share (fresh up to 40%, refresh and
// backlog at least 35% and 20%), so no lane can stall the others. Pass 2 gives
// what is left to fresh announcements first, then to whichever of refresh
// and backlog has waited longest. Waiting time comes from public, neutral
// metadata only (first seen in the index, last checked), never preferences.
export const LANE_SHARE=Object.freeze({fresh:0.40,refresh:0.35,backlog:0.20});
const LANES=["fresh","refresh","backlog"];
const order=(a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id,"en",{numeric:true});
export function selectDue(lanes,budget) {
  const fresh=[...(lanes.fresh||[])],refresh=[...(lanes.refresh||[])],backlog=[...(lanes.backlog||[])];
  // Oldest announcement first; on a tie the nearer concert.
  fresh.sort((a,b)=>a.waitingSince-b.waitingSince||order(a,b));
  // Most overdue first, as before (overdue = time since checked / TTL).
  refresh.sort((a,b)=>b.overdue-a.overdue||order(a,b));
  // Longest waiting first; the legacy backlog shares one start, so by date.
  backlog.sort((a,b)=>a.waitingSince-b.waitingSince||order(a,b));
  const queue={fresh,refresh,backlog},take={fresh:0,refresh:0,backlog:0};
  let left=budget>0?budget:0;
  for(const k of LANES){
    if(!left||!queue[k].length)continue;
    const n=Math.min(queue[k].length,left,Math.max(1,Math.floor(budget*LANE_SHARE[k])));
    take[k]=n;left-=n;
  }
  while(left>0&&take.fresh<fresh.length){take.fresh++;left--;}
  while(left>0){
    const r=refresh[take.refresh],b=backlog[take.backlog];
    if(!r&&!b)break;
    if(r&&(!b||r.waitingSince<=b.waitingSince))take.refresh++;else take.backlog++;
    left--;
  }
  return {selected:[...fresh.slice(0,take.fresh),...refresh.slice(0,take.refresh),...backlog.slice(0,take.backlog)],
    take,pending:{fresh:fresh.length,refresh:refresh.length,backlog:backlog.length},
    // For the run report: since when the longest-waiting item of each lane waited.
    waiting:Object.fromEntries(LANES.map(k=>[k,queue[k].length?Math.min(...queue[k].map(x=>x.waitingSince)):null]))};
}

// First-seen record: when each public concert id first appeared in the day
// index. {legacyAt, ids:{id:ms}}; ids listed when the record began carry
// legacyAt. Neutral public metadata only.
export function validFirstSeen(f,now) {
  return !!f&&typeof f==="object"&&Number.isFinite(f.legacyAt)&&f.legacyAt<=now&&
    !!f.ids&&typeof f.ids==="object"&&!Array.isArray(f.ids);
}
// Start the record from earlier stored day indexes (oldest first): ids in the
// oldest snapshot are the legacy backlog; an id that appeared in a later
// snapshot keeps the time it was first stored, so announcements made just
// before the switch are still treated as new.
export function seedFirstSeen(snapshots,now) {
  const list=(Array.isArray(snapshots)?snapshots:[])
    .filter(s=>Number.isFinite(s?.at)&&s.at<=now&&Array.isArray(s.ids)).sort((a,b)=>a.at-b.at);
  if(!list.length)return null;
  const ids={};
  for(const s of list)for(const raw of s.ids){const id=String(raw);if(/^\d+$/.test(id)&&!(id in ids))ids[id]=s.at;}
  return {legacyAt:list[0].at,ids};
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

export async function collectNeutralPodium({dayCacheEntries={},details={},attempts={},firstSeen=null,startDate,endDate,
    countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,fetcher}) {
  validateWindow(startDate,endDate,now);
  if(!Number.isSafeInteger(maxDetailRequests)||maxDetailRequests<0||maxDetailRequests>2000||
      typeof fetcher!=="function")throw Error("invalid_budget");
  const stats={days:0,missingDays:0,staleDays:0,candidates:0,requests:0,deferred:0,
    failed:0,reused:0,conflicts:0,rejected:0,backoff:0,firstChecks:0,refreshes:0,dateChanged:0,cancelled:0,unverified:0,staleDetails:0,budgetDeferred:0};
  const pool=new Map(),conflicts=new Set(),updated={},nextAttempts={},listed=new Set();
  // Without a valid record, everything listed now is the legacy backlog.
  const hasRecord=validFirstSeen(firstSeen,now);
  const seen=hasRecord?firstSeen:{legacyAt:now,ids:{}};
  const nextSeen={legacyAt:seen.legacyAt,ids:{}};
  // Known id: its stored time. Unknown id: first seen now (new), unless no
  // record exists yet, in which case it belongs to the legacy backlog.
  const seenAt=id=>{const t=seen.ids[id];
    return Number.isFinite(t)&&t<=now?Math.max(t,seen.legacyAt):hasRecord?now:seen.legacyAt;};
  for(let t=Date.parse(startDate);t<=Date.parse(endDate);t+=86400000) {
    stats.days++;
    const date=new Date(t).toISOString().slice(0,10),entry=dayCacheEntries[date];
    if(!Array.isArray(entry?.candidates)){stats.missingDays++;continue;}
    const checked=Date.parse(entry.checkedAt);
    if(!Number.isFinite(checked)||checked>now||now-checked>=20*HOUR)stats.staleDays++;
    for(const row of entry.candidates) {
      const id=String(row?.concertId??"");
      if(/^\d+$/.test(id))listed.add(id);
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
  for(const id of listed)nextSeen.ids[id]=seenAt(id);
  const events=[],fresh=[],backlog=[],refresh=[],work=new Map();
  for(const candidate of pool.values()) {
    const {id,date}=candidate;
    const old=neutralCacheEntry(details[id],candidate,now);
    const retry=retryState(attempts[id],candidate,now);
    const ttl=neutralPodiumTTL(date,now);
    work.set(id,{...candidate,event:old,ttl,retry});
    if(retry)nextAttempts[id]={date:candidate.date,url:candidate.url,agendaTitle:candidate.agendaTitle,failures:retry.failures,lastAttemptAt:retry.lastAttemptAt};
    if(old&&now-Date.parse(old.checkedAt)<ttl){stats.reused++;continue;}
    if(retry&&now-retry.lastAttemptAt<retryDelay(retry.failures)){stats.backoff++;continue;}
    if(old){const checked=Date.parse(old.checkedAt);refresh.push({...candidate,overdue:(now-checked)/ttl,waitingSince:checked+ttl});continue;}
    const first=nextSeen.ids[id];
    // A concert we verified before whose public agenda entry changed (new
    // title, date or link) is news too: it is re-verified before the refresh queue.
    if(details[id]&&String(details[id].concertId)===id){refresh.push({...candidate,overdue:1e9,waitingSince:first});continue;}
    (first>nextSeen.legacyAt?fresh:backlog).push({...candidate,waitingSince:first});
  }
  const plan=selectDue({fresh,refresh,backlog},maxDetailRequests);
  const selected=plan.selected;
  stats.deferred=fresh.length+backlog.length+refresh.length-selected.length;
  const hours=t=>t==null?null:Math.round((now-t)/HOUR);
  stats.queues={firstSeenSince:new Date(nextSeen.legacyAt).toISOString(),
    newlySeen:hasRecord?[...listed].filter(id=>!Number.isFinite(seen.ids[id])).length:0,
    fresh:{pending:fresh.length,selected:plan.take.fresh,oldestWaitingHours:hours(plan.waiting.fresh)},
    refresh:{pending:refresh.length,selected:plan.take.refresh,oldestWaitingHours:hours(plan.waiting.refresh)},
    backlog:{pending:backlog.length,selected:plan.take.backlog,oldestWaitingHours:hours(plan.waiting.backlog)}};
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
  return {events,details:updated,attempts:nextAttempts,firstSeen:nextSeen,stats};
}

// No personalized filters or watched-festival lists cross this interface.
// The caller supplies independent neutral caches and controlled fetchers.
// Cross-source deduplication and cancellation rechecks are separate gates.
export async function collectNeutralCatalogue({dayCacheEntries,details,attempts,firstSeen=null,festivalCache={},officialCache={},
    startDate,endDate,countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,
    podiumFetcher,festivalFetcher,officialFetcher,pause,deadline,forceRefresh=false}) {
  validateWindow(startDate,endDate,now);
  // Reserve the first detail requests for the smaller independent sources;
  // a large Podiuminfo backlog cannot consume their entire runtime budget.
  const festival=await discoverFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:festivalCache,now,fetcher:festivalFetcher,pause,deadline,forceRefresh});
  const official=await discoverOfficialFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:officialCache,now,fetcher:officialFetcher,pause,forceRefresh});
  const podium=await collectNeutralPodium({dayCacheEntries,details,attempts,firstSeen,startDate,endDate,countries,now,
    maxDetailRequests,fetcher:podiumFetcher});
  const festivals=festival.events.map(e=>normalizePublicEvent(e,"festivalinfo",countries,startDate,endDate,now,20*HOUR)).filter(Boolean);
  const officials=official.events.map(e=>normalizePublicEvent(e,"officialfestival",countries,startDate,endDate,now,18*HOUR)).filter(Boolean);
  const events=[...podium.events,...festivals,...officials].sort((a,b)=>a.date.localeCompare(b.date)||
    a.source.localeCompare(b.source)||a.sourceId.localeCompare(b.sourceId));
  return {version:1,generatedAt:new Date(now).toISOString(),startDate,endDate,events,
    coverage:{podiuminfo:podium.stats,festivalinfo:festival.stats,officialfestival:official.stats},
    neutralDetails:podium.details,neutralAttempts:podium.attempts,neutralFirstSeen:podium.firstSeen};
}
