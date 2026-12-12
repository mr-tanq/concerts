// Read and rank in the owner session only; no private data leaves this path.
import {rankVaultCatalogue} from "./vault-concert-ranking.js";
import {mergePrivateDeck,privatePassedRecords,publicSuggestionRecord} from "./private-concert-model.js";
import {searchLocation,matchesLocation} from "../concert-countries.js";
async function publicData(name){
 const response=await fetch(new URL("../../data/"+name,import.meta.url),{cache:"no-cache",credentials:"omit",signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error("catalogue_unavailable");
 return response.json();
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
 let similarity=Array.isArray(entries)?"ok":"unavailable",result;
 const rank=similarityEntries=>rankVaultCatalogue({catalogue,config,today,series:view.timeseries,similarityEntries});
 try{result=rank(similarity==="ok"?entries:[]);}
 catch(e){if(similarity!=="ok")throw e;similarity="unavailable";result=rank([]);}
 return {events:result.events,hidden, catalogue,epoch,today,similarity};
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
 const ranking=rankVaultCatalogue({catalogue:{...catalogue,events:candidates},series,
   config:{...config,location:{...config.location,searchCountries:["NL","BE"],highScoreSearchCountries:["NL","BE"]}},today,similarityEntries:entries,now});
 return {status:"complete",concerts:ranking.events.map(e=>publicSuggestionRecord(e)).filter(Boolean),
   checkedAt:catalogue.generatedAt,coverage:{startDate:catalogue.startDate,endDate:catalogue.endDate,mode:"private-catalogue"},
   warnings:["Location-only listening search covers the verified Netherlands and Belgium catalogue, which is still being completed."]};
}
export async function searchPrivateLocation(data,place,today){
 const view=data.view,epoch=data.auth.epoch();
 const isCurrent=()=>data.mode==="lde"&&data.auth.isSignedIn()&&data.auth.epoch()===epoch&&data.view?.sections?.timeline==="lde";
 if(!isCurrent()||view?.sections?.timeline!=="lde")throw Error("Sign in to the Listening Vault and let your listening statistics load first.");
 const [catalogue,config,entries]=await Promise.all([publicData("neutral-concert-catalogue.json"),publicData("config.json"),data.similarityEntries().catch(()=>[])]);
 if(!isCurrent()||data.view!==view)throw Error("Listening session changed. Search again.");
 if(Date.now()-Date.parse(catalogue.generatedAt)>48*3600000)throw Error("The concert catalogue is out of date. Try again after discovery refreshes.");
 return {result:privateLocationResults({catalogue,config,series:view.timeseries,entries,today,place}),isCurrent};
}
