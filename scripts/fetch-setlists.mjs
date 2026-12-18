#!/usr/bin/env node
import {readFile,writeFile,rename} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {
  resolveSetlist,shouldCheckSetlist,artistKey,targetIdentity,shouldCheckCovers,refreshCoverMetadata
} from './lib/setlist-resolver.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const OUT=path.join(ROOT,'data/setlists.json');
const key=process.env.SETLISTFM_API_KEY;
if (!key) throw new Error('Missing SETLISTFM_API_KEY');
const limit=Number(process.env.MAX_LOOKUPS || 40);
if (!Number.isInteger(limit) || limit<1 || limit>120)
  throw new Error('MAX_LOOKUPS must be 1–120');

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let lastCall=0;

async function get(url) {
  for (let attempt=0;attempt<3;attempt++) {
    await sleep(Math.max(0,650-(Date.now()-lastCall)));
    lastCall=Date.now();
    const response=await fetch(url,{
      headers:{
        'x-api-key':key,
        Accept:'application/json',
        'User-Agent':'ListeningMirror/2.0'
      },
      signal:AbortSignal.timeout(15000)
    });
    if (response.status===404) return null;
    if ((response.status===429 || response.status>=500) && attempt<2) {
      await sleep(response.status===429 ? 10000 : 1000*(attempt+1));
      continue;
    }
    if (!response.ok) throw new Error(`Setlist API HTTP ${response.status}`);
    return response.json();
  }
}

const archive=JSON.parse(
  await readFile(path.join(ROOT,'data/archive.json'),'utf8'));
if (!Array.isArray(archive.concerts)) throw new Error('Invalid archive');

let store={setlists:{}};
try { store=JSON.parse(await readFile(OUT,'utf8')); }
catch (error) { if (error.code!=='ENOENT') throw error; }
if (!store.setlists || typeof store.setlists!=='object'
  || Array.isArray(store.setlists)) throw new Error('Invalid setlist snapshot');

const now=Date.now(), stamp=new Date(now).toISOString(), today=stamp.slice(0,10);
const past=archive.concerts.filter(c=>c.date && c.date<=today)
  .sort((a,b)=>b.date.localeCompare(a.date));
const queue=[],coverQueue=[];

for (const c of past) {
  let entry=store.setlists[c.id];
  if (entry && !entry.artists)
    entry=store.setlists[c.id]={
      artists:entry.artist ? {[artistKey(entry.artist)]:entry} : {}
    };
  if (entry)
    entry.artists=Object.fromEntries(Object.values(entry.artists)
      .filter(Boolean).map(r=>[artistKey(r.artist),r]));

  const billed=c.lineup?.length
    ? c.lineup : [c.artist,...(c.supportingArtists || [])];
  const selected=Array.isArray(c.seenArtists) ? c.seenArtists : billed;
  const artists=[...new Map(selected
    .filter(name=>typeof name==='string' && artistKey(name))
    .map(name=>[artistKey(name),name])).values()];

  for (const artist of artists) {
    const previous=entry?.artists?.[artistKey(artist)];
    if (shouldCheckSetlist(previous,c,artist,now)) queue.push({c,artist});
    else if (shouldCheckCovers(previous,c,artist,now)) coverQueue.push({c,artist,covers:true});
  }
}

const lastAttempt=({c,artist})=>Date.parse(
  store.setlists[c.id]?.artists?.[artistKey(artist)]?.lastAttemptAt
  || '1970-01-01');
queue.sort((a,b)=>lastAttempt(a)-lastAttempt(b));
const coverAttempt=({c,artist})=>Date.parse(
  store.setlists[c.id]?.artists?.[artistKey(artist)]?.coverMetadataCheckedAt || '1970-01-01');
coverQueue.sort((a,b)=>coverAttempt(a)-coverAttempt(b));
// Reserve at most four of the existing lookup slots, without starving
// ordinary setlist discovery even when MAX_LOOKUPS is one.
const coverSlots=Math.min(coverQueue.length, Math.max(0, Math.min(4, Math.floor(limit/5))));
const normal=queue.slice(0,limit-coverSlots);
const selected=[...normal,...coverQueue.slice(0,Math.min(4,limit-normal.length))];

function errorCode(error) {
  const http=/Setlist API HTTP (\d{3})/.exec(
    String(error?.message || '')
  );
  if (http) return 'API_HTTP_'+http[1];
  if (['TimeoutError','AbortError'].includes(error?.name))
    return 'API_TIMEOUT';
  if (error?.name==='SyntaxError') return 'INVALID_JSON';
  if (error?.name==='TypeError') return 'NETWORK_ERROR';
  if (/incomplete/i.test(error?.message || ''))
    return 'INCOMPLETE_SEARCH';
  if (/identity/i.test(error?.message || ''))
    return 'IDENTITY_CHANGED';
  return 'CHECK_ERROR';
}

let errors=0, attempted=0, consecutiveErrors=0, stoppedReason=null;
for (const {c,artist,covers} of selected) {
  attempted++;
  const entry=store.setlists[c.id] ||= {artists:{}};
  const previous=entry.artists[artistKey(artist)];
  try {
    if (covers) {
      entry.artists[artistKey(artist)]=await refreshCoverMetadata(previous,c,artist,get,now);
      consecutiveErrors=0;
      console.log(`${c.date} ${artist}: cover metadata checked`);
      continue;
    }
    const result=await resolveSetlist(c,artist,get,now);
    const compatible=!previous?.targetIdentity
      || previous.targetIdentity===targetIdentity(c,artist);
    const kept=compatible && previous?.sets?.length ? previous : null;
    entry.artists[artistKey(artist)]={
      ...(result || kept || {artist,sets:[]}),
      matchingVersion:5,targetIdentity:targetIdentity(c,artist),
      matchType:result?.matchType || kept?.matchType
        || (kept ? 'unverified' : 'missing'),
      checkedAt:(result || !kept) ? stamp : kept.checkedAt,
      lastExactCheckAt:stamp,lastAttemptAt:stamp,lastError:null
    };
    consecutiveErrors=0;
    console.log(`${c.date} ${artist}: ${
      result?.matchType || (kept ? 'saved result retained' : 'no verified match')
    }`);
  } catch (error) {
    errors++;
    consecutiveErrors++;
    const code=errorCode(error);
    entry.artists[artistKey(artist)]={
      ...(previous || {artist,sets:[]}),
      ...(covers ? {coverMetadataCheckedAt:stamp} : {lastAttemptAt:stamp}),lastError:code
    };
    console.warn(`${c.date} ${artist}: ${code}; previous result retained`);

    if (['API_HTTP_401','API_HTTP_403','API_HTTP_429'].includes(code)
      || consecutiveErrors>=3) {
      stoppedReason=code;
      console.warn(`Stopping requests: ${code}. Saving completed results; remaining concerts stay pending.`);
      break;
    }
  }
}

const results=Object.values(store.setlists)
  .flatMap(entry=>Object.values(entry.artists || {}));
const snapshot={
  $schema:'Listening Mirror Setlists v3',
  meta:{
    lastUpdated:stamp,checked:results.length,
    withSetlist:results.filter(r=>r.sets?.length).length,
    references:results.filter(r=>['tour-reference','similar-show'].includes(r.matchType)).length,
    remaining:Math.max(0,queue.length+coverQueue.length-attempted+errors),errors,stoppedReason
  },
  setlists:store.setlists
};
await writeFile(OUT+'.tmp',JSON.stringify(snapshot,null,2)+'\n');
await rename(OUT+'.tmp',OUT);
console.log(`Checked ${attempted}; errors ${errors}; remaining ${snapshot.meta.remaining}.`);
