// Read and rank in the owner session only; no private data leaves this path.
import {rankVaultCatalogue} from "./vault-concert-ranking.js";
import {mergePrivateDeck,privatePassedRecords,publicSuggestionRecord} from "./private-concert-model.js";
import {searchLocation,matchesLocation} from "../concert-countries.js";
import {similarityCacheAvailability} from "./similarity-cache.js";
import {normalizeArtistKey} from "./provider.js";

// A taste-only view. Keep the original complete series for history and totals.
export function discoverySeries(view){
 const series=view?.timeseries;
 const own=new Set((view?.identity?.myCreations?.overall||[]).map(a=>normalizeArtistKey(a.name)));
 if(!series?.artists||!own.size)return series;
 return {...series,artists:Object.fromEntries(Object.entries(series.artists).filter(([,a])=>!own.has(normalizeArtistKey(a.name))))};
}
async function publicData(name){
 const response=await fetch(new URL("../../data/"+name,import.meta.url),{cache:"no-cache",credentials:"omit",signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error("catalogue_unavailable");
 return response.json();
}
// Both discovery entry points keep direct matches when similarity is missing.
// Status describes the available evidence, not the completeness of providers.
function rankWithOptionalSimilarity({catalogue,config,today,series,entries,now=Date.now()}){
 let similarity=config?.discovery?.includeSimilarArtists===true?similarityCacheAvailability(entries,now):"disabled";
 const list=Array.isArray(entries)?entries:[];
 const rank=similarityEntries=>rankVaultCatalogue({catalogue,config,today,series,similarityEntries,now});
 try{return {ranking:rank(list),similarity};}
 catch(error){
  if(!list.length||similarity==="disabled")throw error;
  similarity="unavailable";
  return {ranking:rank([]),similarity};
 }
}
export async function loadPrivateDiscovery(data,today){
 const view=data.view,auth=data.auth,epoch=auth.epoch();
 if(data.mode!=="lde"||!auth.isSignedIn()||view?.sections?.timeline!=="lde")return null;
 const current=()=>auth.isSignedIn()&&auth.epoch()===epoch&&data.view===view;
 // Similar artists are optional: if their cache cannot be read (or is
 // malformed), direct matches are still ranked and shown, without them.
 const [catalogue,config,entries,hidden]=await Promise.all([
   publicData("neutral-concert-catalogue.json"),publicData("config.json"),
   Promise.resolve().then(()=>data.similarityEntries()).catch(()=>null),data.hiddenSuggestions()]);
 if(!current())return null;
 if(!Array.isArray(hidden))throw Error("private_discovery_unavailable");
 if(Date.now()-Date.parse(catalogue.generatedAt)>48*3600000)throw Error("catalogue_outdated");
 const {ranking,similarity}=rankWithOptionalSimilarity({catalogue,config,today,series:discoverySeries(view),entries});
 return {events:ranking.events,hidden,catalogue,epoch,today,similarity,complete:ranking.complete};
}
export function privateDeckState(snapshot,queue,states,hidden,pending){
 const merged=mergePrivateDeck(queue,snapshot.events,states,hidden,pending);
 return {...merged,passed:privatePassedRecords(snapshot.catalogue,hidden,snapshot.today)
   .filter(c=>!states.planned?.some(p=>p.recommendationId===c.id||p.id===c.id))};
}

/** Location-only search: never submit listening seeds to GitHub. Explicit
 * geography can include BE without the automatic recommendation threshold.
 * Other countries are not covered by this neutral source catalogue. */
export function privateLocationResults({catalogue,config,series,entries,today,place,now=Date.now()}){
 const scope=searchLocation(place);
 if(scope.country&&!["NL","BE"].includes(scope.country))throw Error("Location-only listening search currently covers the Netherlands and Belgium. Enter an artist for worldwide search.");
 const candidates=catalogue.events.filter(e=>matchesLocation(e,scope));
 const {ranking,similarity}=rankWithOptionalSimilarity({catalogue:{...catalogue,events:candidates},series,
   config:{...config,location:{...config.location,searchCountries:["NL","BE"],highScoreSearchCountries:["NL","BE"]}},today,entries,now});
 const warnings=[];
 if(!ranking.complete)warnings.push("The verified Netherlands and Belgium catalogue has incomplete coverage.");
 if(similarity==="unavailable"||similarity==="partial")warnings.push("Similar-artist data is incomplete; direct matches are still included.");
 return {status:warnings.length?"partial":"complete",concerts:ranking.events.map(e=>publicSuggestionRecord(e)).filter(Boolean),
   checkedAt:catalogue.generatedAt,coverage:{startDate:catalogue.startDate,endDate:catalogue.endDate,mode:"private-catalogue",complete:ranking.complete,similarity},
   warnings};
}
export async function searchPrivateLocation(data,place,today){
 const view=data.view,epoch=data.auth.epoch();
 const isCurrent=()=>data.mode==="lde"&&data.auth.isSignedIn()&&data.auth.epoch()===epoch&&data.view?.sections?.timeline==="lde";
 if(!isCurrent()||view?.sections?.timeline!=="lde")throw Error("Sign in to the Listening Vault and let your listening statistics load first.");
 const [catalogue,config,entries]=await Promise.all([publicData("neutral-concert-catalogue.json"),publicData("config.json"),Promise.resolve().then(()=>data.similarityEntries()).catch(()=>null)]);
 if(!isCurrent()||data.view!==view)throw Error("Listening session changed. Search again.");
 if(Date.now()-Date.parse(catalogue.generatedAt)>48*3600000)throw Error("The concert catalogue is out of date. Try again after discovery refreshes.");
 return {result:privateLocationResults({catalogue,config,series:discoverySeries(view),entries,today,place}),isCurrent};
}
