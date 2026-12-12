#!/usr/bin/env node
import { readFile, writeFile, appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as cheerio from "cheerio";
import { discoverSchedulePages } from "./sources/schedule-discovery.mjs";
import { publisherConfigs, isOrganizer, venueOnPage, ziggoCandidates, ziggoAPI, parseZiggo, completeOfficialPage } from "./sources/schedule-providers.mjs";
import { localDate, validDate, venueInstant } from "../js/concert-schedule.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export { parseSchedule, mergeSchedule, normalize } from "./sources/concert-schedule.mjs";
import { parseSchedule, mergeSchedule, normalize, matchName, venueConfig, zoneFor, allowedURL } from "./sources/concert-schedule.mjs";

export function checkPhase(concert, now = Date.now(), force = false) {
  if (!validDate(concert.date) || !zoneFor(concert)) return null;
  const today = localDate(now,zoneFor(concert)), s = concert.schedule?.date === concert.date ? concert.schedule : null;
  if (concert.date < today) return null;
  const requested = Date.parse(s?.refreshRequestedAt), attempted = Date.parse(s?.lastAttemptAt);
  const pending = Number.isFinite(requested) && requested <= now && now-requested < 86400000 && (!Number.isFinite(attempted) || requested > attempted);
  if (pending && (!Number.isFinite(attempted) || now-attempted >= 5*60000)) return "manual";
  if (s?.lastAttemptAt && now - Date.parse(s.lastAttemptAt) < 50*60000) return null;
  if (force) return "manual";
  if (concert.date === today) {
    if (s?.end?.at && now >= Date.parse(s.end.at)) return null;
    return "sameDay"; // hourly on the day; clock rendering itself makes no requests.
  }
  // 20:00 is ONLY a check scheduling anchor when no published time exists; never a display time.
  const anchor = Date.parse(s?.doors?.at || s?.start?.at || s?.main?.at || venueInstant(concert.date,"20:00",zoneFor(concert)));
  const hours = (anchor-now)/3600000;
  if (hours <= 24) return s?.checks?.before24h ? null : "before24h";
  if (hours <= 48) return s?.checks?.before48h ? null : "before48h";
  if (s?.lastAttemptAt && now - Date.parse(s.lastAttemptAt) < 24*3600000) return null;
  return s?.lastCheckedAt ? null : "initial";
}

// Nights further than a week away are re-checked slowly, so opening acts
// announced weeks or months ahead still appear: daily within 30 days,
// weekly beyond. Within a week the timed phases above apply unchanged.
const DAY = 86400000;
// Far-ahead checks are batched into one run every two hours (the :17 run of
// even UTC hours), at most five nights each, so planned.json is not
// rewritten every half hour: up to 60 nights a day.
export const PERIODIC_PER_RUN = 5;
export function periodicRun(now = Date.now()) {
  const d = new Date(now);
  return d.getUTCHours() % 2 === 0 && d.getUTCMinutes() < 45; // a late-starting :17 run still counts
}

export function schedulePhase(concert, nextId, now = Date.now(), force = false) {
  const phase = checkPhase(concert, now, force);
  if (phase === "manual" || concert.id === nextId) return phase;
  const ahead = Date.parse(`${concert.date}T12:00Z`) - now;
  if (!(ahead > 7 * DAY)) return phase;
  if (!checkPhase(concert, now, true)) return null; // past, invalid, or checked in the last 50 minutes
  const s = concert.schedule?.date === concert.date ? concert.schedule : null;
  const last = Date.parse(s?.lastAttemptAt);
  if (Number.isFinite(last) && now - last < (ahead > 30 * DAY ? 7 : 1) * DAY) return null;
  return phase === "initial" ? "initial" : "periodic";
}

export async function fetchPage(url, hosts) {
  let current = allowedURL(url,hosts); if (!current) throw new Error("Unapproved source host");
  for (let redirect=0;redirect<5;redirect++) {
    const res = await fetch(current,{redirect:"manual",signal:AbortSignal.timeout(12000),headers:{"User-Agent":"ListeningMirrorSchedule/2.0 (+https://github.com/mr-tanq/concerts)",Accept:"text/html,application/json,application/xml","Accept-Language":"nl-NL,nl;q=0.9,en;q=0.8"}});
    if ([301,302,303,307,308].includes(res.status)) { current=allowedURL(new URL(res.headers.get("location"),current).href,hosts);if(!current) throw new Error("Redirect outside venue");continue; }
    if (!res.ok || res.status === 202) throw new Error(`HTTP ${res.status}`);
    const html = await res.text(); if (html.length>5_000_000) throw new Error("Page too large");
    return {html,url:current};
  }
  throw new Error("Too many redirects");
}

export async function enrichOne(concert, now, phase, fetcher = fetchPage) {
  const config = venueConfig(concert), host = config?.[1];
  const configs = publisherConfigs(concert,config);
  const official = configs.map(c=>c[1]);
  const secondary = ["podiuminfo.nl"];
  const attempts = [], deadline = Date.now()+150000;
  let requests = 0;
  const read = async (url,hosts) => {
    if (++requests > 48 || Date.now() > deadline) throw new Error("Check budget reached");
    try { const page = await fetcher(url,hosts); attempts.push({url,status:"fetched"}); return page; }
    catch(e) { attempts.push({url,status:"fetch-failed",reason:e.message}); throw e; }
  };
  read.cacheKey = fetcher;
  const results=[], candidates=new Set(), visited=new Set();
  const add = url => { const u=allowedURL(url,official); if(u) candidates.add(u); };
  for (const url of [concert.officialEventUrl,concert.officialUrl,concert.ticketUrl,...(concert.scheduleSourceUrls || []), ...(concert.schedule?.sources || []).filter(s=>s.kind==="official").map(s=>s.url)]) add(url);
  if (allowedURL(concert.sourceUrl,official)) add(concert.sourceUrl);
  const sourceId = concert.source === "podiuminfo" && /^\d+$/.test(String(concert.sourceId || "")) ? concert.sourceId : String(concert.id || "").match(/podiuminfo-(\d+)/)?.[1];
  const podium = allowedURL(concert.sourceUrl,secondary) || (sourceId ? `https://www.podiuminfo.nl/concert/${sourceId}/` : null);
  if (podium) try {
    const page=await read(podium,secondary), parsed=parseSchedule(page.html,concert,page.url,"secondary",now);
    if(parsed) {
      results.push(parsed);
      const $=cheerio.load(page.html);$("a[href]").each((_,n)=>{try{add(new URL($(n).attr("href"),page.url).href);}catch{}});
    }
  } catch(e) { console.warn(`${concert.id}: secondary ${e.message}`); }
  const parseOfficial = async url => {
    if(visited.has(url)) return false;visited.add(url);
    try {
      const api=ziggoAPI(url);
      const page=await read(api || url,official);
      if (!allowedURL(page.url,official)) return false;
      const publisher=new URL(page.url).hostname.replace(/^www\./,"");
      if (!api && isOrganizer(concert,publisher,config) && !venueOnPage(page.html,concert)) {
        attempts.push({url,status:"venue-mismatch"}); return false;
      }
      let parsed=api ? parseZiggo(JSON.parse(page.html),concert,url,now) : parseSchedule(page.html,concert,page.url,"official",now);
      if(!parsed && !api) parsed=await completeOfficialPage(page,concert,now,read);
      if(parsed){results.push(parsed);attempts.push({url,status:Object.keys(parsed.values).length ? "verified" : "verified-no-times"});return true;}
      attempts.push({url,status:"identity-unverified"});
    } catch(e){console.warn(`${concert.id}: venue ${e.message}`);} return false;
  };
  if(host === "ziggodome.nl") try { for(const url of await ziggoCandidates(concert,read)) add(url); }
  catch(e) { console.warn(`${concert.id}: Ziggo search ${e.message}`); }
  for(const url of candidates) if(visited.size<8) await parseOfficial(url);
  for(const publisher of configs) {
    if (Date.now()>deadline || requests>=48) break;
    // Keep looking at verified publishers while explicit act times are missing.
    const verified=mergeSchedule({...concert,schedule:undefined},results.filter(r=>r.source.kind==="official"),now,phase);
    if(verified.doors.time && verified.main.time && verified.end.time
      && verified.support.every(act=>act.time)) break;
    if(results.some(r=>r.source.label===publisher[1])) continue;
    await discoverSchedulePages(concert, publisher, read, parseOfficial);
  }
  const schedule=mergeSchedule(concert,results,now,phase);
  schedule.discovery={version:2,attempts:attempts.slice(-64),configured:official,requests};
  schedule.availability = !official.length ? "unsupported-venue" :
    !results.some(r=>r.source.kind==="official") ? "official-unverified" :
    results.some(r=>Object.keys(r.values).length) ? "published" : "not-published";
  return schedule;
}

export function applyUpdates(data, updates) {
  let changed=false;
  for(const update of updates) {
    const c=data.concerts.find(c=>c.id===update.id && c.date===update.date && normalize(c.artist)===normalize(update.artist) && normalize(c.venue)===normalize(update.venue));
    if(!c || Date.parse(c.schedule?.lastAttemptAt || 0)>Date.parse(update.schedule.lastAttemptAt)) continue;
    const schedule = {...update.schedule};
    // Keep a refresh requested while this fetch was in flight.
    if (Date.parse(c.schedule?.refreshRequestedAt) > Date.parse(schedule.refreshRequestedAt || 0)) schedule.refreshRequestedAt=c.schedule.refreshRequestedAt;
    if(JSON.stringify(c.schedule)!==JSON.stringify(schedule)){c.schedule=schedule;changed=true;}
  }
  if(changed){data.meta ||= {};data.meta.lastUpdated=new Date().toISOString();}
  return changed;
}

export async function publishUpdates(updates, request, branch="main") {
  for(let attempt=0;attempt<4;attempt++) {
    const file=await request(`contents/data/planned.json?ref=${encodeURIComponent(branch)}`);
    const data=JSON.parse(Buffer.from(file.content,"base64").toString("utf8"));
    if(!Array.isArray(data.concerts)) throw new Error("Invalid planned snapshot");
    if(!applyUpdates(data,updates)) return false;
    try {
      await request("contents/data/planned.json",{method:"PUT",body:JSON.stringify({message:"chore: refresh concert schedules",branch,sha:file.sha,content:Buffer.from(JSON.stringify(data,null,2)+"\n").toString("base64")})});return true;
    } catch(e) { if(![409,422].includes(e.status) || attempt===3) throw e; }
  }
}

async function main() {
  const file=path.join(ROOT,"data/planned.json"), data=JSON.parse(await readFile(file,"utf8"));
  if(!Array.isArray(data.concerts)) throw new Error("Invalid planned.json");
  const now=Date.now(), stamp=new Date(now).toISOString(), today=localDate(now);
  const future=data.concerts.filter(c=>validDate(c.date) && c.date>=today).sort((a,b)=>a.date.localeCompare(b.date));
  const updates=[];
  let periodic=periodicRun(now) || process.argv.includes("--force") ? 0 : PERIODIC_PER_RUN;
  for(const c of future) {
    const phase=schedulePhase(c,future[0]?.id,now,process.argv.includes("--force"));if(!phase) continue;
    // Slow far-ahead checks: only in batch runs, a few per run, soonest first.
    if((phase==="periodic" || phase==="initial") && Date.parse(`${c.date}T12:00Z`)-now>7*DAY && ++periodic>PERIODIC_PER_RUN) continue;
    const schedule=await enrichOne(c,stamp,phase);updates.push({id:c.id,date:c.date,artist:c.artist,venue:c.venue,schedule});
    console.log(`${c.artist} ${c.date}: ${phase}, ${schedule.lastError || `${schedule.sources.length} sources`}${schedule.fullTimetable ? ", full running order" : ""}; acts: ${(schedule.support || []).map(a => `${a.name} ${a.time || "TBA"}`).join(", ") || "none"}`);
  }
  if(process.argv.includes("--publish")) {
    const token=process.env.GITHUB_TOKEN, repo=process.env.GITHUB_REPOSITORY;
    if(!token || !/^[\w.-]+\/[\w.-]+$/.test(repo || "")) throw new Error("Missing repository/token");
    const request=async(endpoint,options={})=>{
      const res=await fetch(`https://api.github.com/repos/${repo}/${endpoint}`,{...options,signal:AbortSignal.timeout(20000),headers:{Authorization:`Bearer ${token}`,Accept:"application/vnd.github+json","Content-Type":"application/json","X-GitHub-Api-Version":"2022-11-28"}});
      if(!res.ok){const e=new Error(`GitHub HTTP ${res.status}`);e.status=res.status;throw e;}return res.json();
    };
    const changed=updates.length ? await publishUpdates(updates,request,process.env.GITHUB_REF_NAME || "main") : false;
    if(process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,`changed=${changed}\n`);
  } else if(applyUpdates(data,updates)) await writeFile(file,JSON.stringify(data,null,2)+"\n");
  for (const update of updates.filter(u => u.schedule.lastError)) {
    console.warn(`${update.artist}: schedule unavailable; keeping TBA/previous confirmed times for the next check.`);
  }
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(e=>{console.error(e.message);process.exitCode=1;});
