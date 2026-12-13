// Private matching of public, verified catalogue records to the complete
// weekly Vault view. Pure: no network, persistence, RPC or publication.
import { isTributeBilling } from "../artist-lineup.js";
import { normalizeArtistKey } from "./provider.js";
import { sameSearchConcert } from "../concert-search-model.js";
import { freshSimilarityIndex } from "./similarity-cache.js";
const fold=n=>normalizeArtistKey(n).replace(/[-\u2010-\u2015]/g," ").replace(/\s+/g," ").trim();
const day=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const DAY=86400000;
export function fullListeningIndex(series,today,{lookbackDays=180,minPlaycount=5}={}){
  if(series?.meta?.source!=="lde"||series.meta.artistsComplete!==true||series.meta.backfillComplete!==true||
    !series.artists||typeof series.artists!=="object"||!day(today))throw Error("vault_weekly_unavailable");
  if(!Number.isSafeInteger(lookbackDays)||lookbackDays<1||!Number.isSafeInteger(minPlaycount)||minPlaycount<0)throw Error("invalid_discovery_config");
  const rows=new Map(),cutoff=Date.parse(today)-lookbackDays*DAY;
  for(const a of Object.values(series.artists)){
    const k=fold(a?.name);
    if(!k||!a.weeks||typeof a.weeks!=="object")throw Error("invalid_weekly_artist");
    let plays=0,recent=0;
    for(const [w,n]of Object.entries(a.weeks)){
      if(!day(w)||!Number.isSafeInteger(n)||n<0)throw Error("invalid_weekly_count");
      plays+=n;
      // Week-level approximation, not exact daily recency or confirmed silence.
      if(Date.parse(w)>=cutoff&&w<=today)recent+=n;
    }
    const old=rows.get(k);
    rows.set(k,{name:old?.name||a.name,plays:plays+(old?.plays||0),recent:recent+(old?.recent||0)});
  }
  const eligible=[...rows.entries()].filter(([,a])=>a.plays>=minPlaycount&&a.plays>0);
  let max=1,maxRecent=1;
  for(const [,a]of eligible){max=Math.max(max,a.plays);maxRecent=Math.max(maxRecent,a.recent);}
  return {totalArtists:rows.size,index:new Map(eligible.map(([k,a])=>[k,{...a,frequency:a.plays/max,recency:a.recent/maxRecent}]))};
}
function verifiedURL(value){
  try{const u=new URL(value);return u.protocol==="https:"&&!u.username&&!u.password&&!u.port;}catch{return false;}
}
const label=s=>s>=70?"Excellent match":s>=45?"Strong match":s>=25?"Possible match":"Weak match";
export function rankVaultCatalogue({catalogue,series,config,today,similarityEntries=[],now=Date.now()}){
  if(catalogue?.version!==1||!Array.isArray(catalogue.events)||!day(catalogue.startDate)||!day(catalogue.endDate)||
    catalogue.startDate>catalogue.endDate||!Number.isFinite(Date.parse(catalogue.generatedAt))||
    !day(today))throw Error("catalogue_unavailable");
  const d=config?.discovery,l=config?.location,w=config?.scoring?.weights;
  if(!d||!l||!w||!Array.isArray(l.searchCountries)||
    !["directArtistMatch","listeningFrequency","listeningRecency","distanceBonus"].every(k=>Number.isFinite(w[k]))||
    !Number.isFinite(d.minScoreToShow))throw Error("invalid_discovery_config");
  const {totalArtists,index}=fullListeningIndex(series,today,{lookbackDays:d.lookbackDays??180,minPlaycount:d.minPlaycountToTrack??0});
  const related=d.includeSimilarArtists===true?freshSimilarityIndex(similarityEntries,index,now):new Map();
  const candidates=[];let stale=0,invalid=0;
  for(const e of catalogue.events){
    if(!e||!["podiuminfo","festivalinfo","officialfestival"].includes(e.source)||
       !e.sourceId||!day(e.date)||!day(e.endDate)||e.endDate<e.date||!e.venue||!e.city||
       !Array.isArray(e.lineup)||!e.lineup.every(n=>typeof n==="string")||!verifiedURL(e.sourceUrl)||
       !Number.isFinite(Date.parse(e.checkedAt))||Date.parse(e.checkedAt)>Date.parse(catalogue.generatedAt)){invalid++;continue;}
    if(e.cancelled||isTributeBilling(e)||e.endDate<today||e.date>catalogue.endDate)continue;
    if(e.stale!==false){stale++;continue;}
    const names=new Map();
    for(const name of e.lineup){
      const k=fold(name),a=index.get(k);
      if(a)names.set(k,a);
    }
    const ranked=[...names.values()].sort((a,b)=>(b.frequency+b.recency)-(a.frequency+a.recency)||a.name.localeCompare(b.name));
    let match,artist,score;
    if(ranked.length){
      const p=ranked[0];artist=p.name;
      score=Math.round(Math.max(0,Math.min(100,w.directArtistMatch+w.listeningFrequency*p.frequency+
        w.listeningRecency*p.recency+Math.min((ranked.length-1)*4,12)+(e.country===l.homeCountry?w.distanceBonus:0))));
      match={score,label:label(score),matchedBy:"direct",matchedArtists:ranked.map(a=>a.name)};
    }else{
      if(!Number.isFinite(w.similarArtistMatch))continue;
      const edges=e.lineup.flatMap(n=>related.get(normalizeArtistKey(n))||[]);
      if(!edges.length)continue;
      // No calibrated provider similarity strength exists. Apply seed affinity
      // and the existing similar-match weight, not a fictional strength score.
      const evidenceScore=x=>w.similarArtistMatch+w.listeningFrequency*x.frequency+w.listeningRecency*x.recency+(e.country===l.homeCountry?w.distanceBonus:0);
      edges.sort((a,b)=>evidenceScore(b)-evidenceScore(a)||a.artist.localeCompare(b.artist)||a.seed.localeCompare(b.seed));
      const p=edges[0];artist=p.artist;
      score=Math.round(Math.max(0,Math.min(100,w.directArtistMatch-1,evidenceScore(p))));
      const evidence=edges.filter(x=>normalizeArtistKey(x.artist)===normalizeArtistKey(artist));
      match={score,label:label(score),matchedBy:"similar",matchedArtists:[artist],
        similarTo:[...new Set(evidence.map(x=>x.seed))],
        similaritySources:[...new Set(evidence.map(x=>x.source))]};
    }
    const countries=score>=(l.highScoreThreshold??Infinity)?l.highScoreSearchCountries||l.searchCountries:l.searchCountries;
    if(score<d.minScoreToShow||(!countries.includes(e.country)&&!(e.country===null&&l.allowUnknownCountry)))continue;
    candidates.push({...e,artist,match});
  }
  // Prefer official festival evidence when the same edition occurs in both sources.
  const sourceRank={officialfestival:0,festivalinfo:1,podiuminfo:2};
  candidates.sort((a,b)=>Number(b.match.matchedBy==="direct")-Number(a.match.matchedBy==="direct")||sourceRank[a.source]-sourceRank[b.source]||b.match.score-a.match.score||a.date.localeCompare(b.date));
  const events=[];
  for(const c of candidates)if(!events.some(e=>sameSearchConcert(e,c)))events.push(c);
  events.sort((a,b)=>b.match.score-a.match.score||a.date.localeCompare(b.date)||a.sourceId.localeCompare(b.sourceId));
  return {private:true,complete:catalogue.complete===true&&invalid===0&&stale===0,
    totalArtists,eligibleArtists:index.size,scanned:catalogue.events.length,invalid,stale,duplicates:candidates.length-events.length,
    generatedAt:catalogue.generatedAt,events};
}
