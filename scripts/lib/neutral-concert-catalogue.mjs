// Neutral catalogue pilot. No owner data, recommendations, database, or file
// writes. The public day index supplies candidates; each own page verifies
// its event. A bounded request budget is intentionally reported as incomplete.
import { parseConcertPageTitle, parseConcertCountry } from "../sources/podiuminfo.mjs";
import { discoverFestivals } from "../sources/festivalinfo.mjs";
import { discoverOfficialFestivals } from "../sources/official-festivals.mjs";

const day = d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const HOUR=3600000;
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
  if(e.cancelled || !day(e.date)||!day(end)||end<e.date||end<startDate||e.date>endDate||
      !countries.includes(e.country)||!Array.isArray(e.lineup)||!e.lineup.length||
      e.lineup.some(n=>typeof n!=="string"||!n.trim())||!e.venue||!e.city||
      !e.concertId||!safeHTTPS(e.url))return null;
  const checkedAt=typeof e.checkedAt==="number"?e.checkedAt:Date.parse(e.checkedAt);
  if(!Number.isFinite(checkedAt)||checkedAt>now)return null;
  // Closed projection: no affinity, match, recommendation or user fields.
  return {source,sourceId:String(e.concertId),date:e.date,endDate:end,
    venue:e.venue,city:e.city,country:e.country,lineup:[...new Set(e.lineup)],
    festivalName:e.festivalName||null,isFestival:!!e.isFestival,
    sourceUrl:safeHTTPS(e.url),image:safeHTTPS(e.image),ticketUrl:safeHTTPS(e.ticketUrl),
    checkedAt:new Date(checkedAt).toISOString(),stale:now-checkedAt>=ttl};
}

export async function collectNeutralPodium({dayCacheEntries={},details={},startDate,endDate,
    countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,fetcher}) {
  validateWindow(startDate,endDate,now);
  if(!Number.isSafeInteger(maxDetailRequests)||maxDetailRequests<0||maxDetailRequests>500||
      typeof fetcher!=="function")throw Error("invalid_budget");
  const stats={days:0,missingDays:0,staleDays:0,candidates:0,requests:0,deferred:0,
    failed:0,reused:0,conflicts:0,rejected:0};
  const pool=new Map(),conflicts=new Set(),updated={};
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
      const old=pool.get(id);
      if(old&&(old.date!==date||old.url!==url)){pool.delete(id);conflicts.add(id);stats.conflicts++;continue;}
      pool.set(id,{id,date,url});
    }
  }
  stats.candidates=pool.size;
  const events=[];
  for(const candidate of pool.values()) {
    const {id,date,url}=candidate;
    const old=details[id],checked=Date.parse(old?.checkedAt);
    // Only caches produced by this neutral collector can be reused.
    const usable=old?.neutralVersion===1&&old.date===date&&old.url===url&&
      Number.isFinite(checked)&&checked<=now;
    let event=usable?old:null;
    if(usable&&now-checked<24*HOUR)stats.reused++;
    else if(stats.requests>=maxDetailRequests){stats.deferred++;}
    else {
      stats.requests++;
      try {
        const html=await fetcher(url);
        const parsed=parseConcertPageTitle(html,null);
        if(!parsed||parsed.date!==date)throw Error("unverified_detail");
        event={...parsed,concertId:id,url,checkedAt:new Date(now).toISOString(),
          country:parseConcertCountry(html,parsed),neutralVersion:1};
      }catch{stats.failed++;}
    }
    if(!event)continue;
    updated[id]=event;
    const publicEvent=normalizePublicEvent(event,"podiuminfo",countries,startDate,endDate,now,24*HOUR);
    if(publicEvent)events.push(publicEvent);else stats.rejected++;
  }
  return {events,details:updated,stats};
}

// No personalized filters or watched-festival lists cross this interface.
// The caller supplies independent neutral caches and controlled fetchers.
// Cross-source deduplication and cancellation rechecks are separate gates.
export async function collectNeutralCatalogue({dayCacheEntries,details,festivalCache={},officialCache={},
    startDate,endDate,countries=["NL","BE"],now=Date.now(),maxDetailRequests=50,
    podiumFetcher,festivalFetcher,officialFetcher,pause,deadline}) {
  validateWindow(startDate,endDate,now);
  const podium=await collectNeutralPodium({dayCacheEntries,details,startDate,endDate,countries,now,
    maxDetailRequests,fetcher:podiumFetcher});
  const festival=await discoverFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:festivalCache,now,fetcher:festivalFetcher,pause,deadline});
  const official=await discoverOfficialFestivals({neutralCatalogue:true,startDate,endDate,countries,
    cache:officialCache,now,fetcher:officialFetcher,pause});
  const festivals=festival.events.map(e=>normalizePublicEvent(e,"festivalinfo",countries,startDate,endDate,now,20*HOUR)).filter(Boolean);
  const officials=official.events.map(e=>normalizePublicEvent(e,"officialfestival",countries,startDate,endDate,now,18*HOUR)).filter(Boolean);
  const events=[...podium.events,...festivals,...officials].sort((a,b)=>a.date.localeCompare(b.date)||
    a.source.localeCompare(b.source)||a.sourceId.localeCompare(b.sourceId));
  return {version:1,generatedAt:new Date(now).toISOString(),startDate,endDate,events,
    coverage:{podiuminfo:podium.stats,festivalinfo:festival.stats,officialfestival:official.stats},
    neutralDetails:podium.details};
}
