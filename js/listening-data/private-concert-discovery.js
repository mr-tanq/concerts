// Read and rank in the owner session only; no private data leaves this path.
import {rankVaultCatalogue} from "./vault-concert-ranking.js";
import {mergePrivateDeck,privatePassedRecords} from "./private-concert-model.js";
async function publicData(name){
 const response=await fetch(new URL("../../data/"+name,import.meta.url),{cache:"no-cache",credentials:"omit",signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error("catalogue_unavailable");
 return response.json();
}
export async function loadPrivateDiscovery(data,today){
 const view=data.view,auth=data.auth,epoch=auth.epoch();
 if(data.mode!=="lde"||!auth.isSignedIn()||view?.sections?.timeline!=="lde")return null;
 const current=()=>auth.isSignedIn()&&auth.epoch()===epoch&&data.view===view;
 const [catalogue,config,entries,hidden]=await Promise.all([
   publicData("neutral-concert-catalogue.json"),publicData("config.json"),data.similarityEntries(),data.hiddenSuggestions()]);
 if(!current())return null;
 if(!Array.isArray(entries)||!Array.isArray(hidden))throw Error("private_discovery_unavailable");
 if(Date.now()-Date.parse(catalogue.generatedAt)>48*3600000)throw Error("catalogue_outdated");
 const result=rankVaultCatalogue({catalogue,config,today,series:view.timeseries,similarityEntries:entries});
 return {events:result.events,hidden, catalogue,epoch,today};
}
export function privateDeckState(snapshot,queue,states,hidden,pending){
 const merged=mergePrivateDeck(queue,snapshot.events,states,hidden,pending);
 return {...merged,passed:privatePassedRecords(snapshot.catalogue,hidden,snapshot.today)
   .filter(c=>!states.planned?.some(p=>p.recommendationId===c.id||p.id===c.id))};
}
