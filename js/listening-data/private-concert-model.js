// Pure model: the ranked event and explanation never become a public write.
// The user can explicitly copy the underlying public source event into
// the existing manual Deciding flow. Only fields from the neutral record.
import {isTributeBilling} from "../artist-lineup.js";
import {concertSearchState,sameSearchConcert} from "../concert-search-model.js";
export function publicSuggestionRecord(e,now=new Date().toISOString()){
 const id=String(e?.sourceId||"");
 if(!["podiuminfo","festivalinfo","officialfestival"].includes(e?.source)||!/^[A-Za-z0-9._:-]{1,140}$/.test(id)||
  !Array.isArray(e.lineup)||!e.lineup.length||!e.lineup.every(n=>typeof n==="string"&&n.trim())||
  typeof e.venue!=="string"||!e.venue||typeof e.city!=="string"||!e.city||
  !/^\d{4}-\d{2}-\d{2}$/.test(e.date)||!(/^\d{4}-\d{2}-\d{2}$/.test(e.endDate))||e.endDate<e.date||e.stale!==false||e.cancelled||isTributeBilling(e))return null;
 const safe=v=>{try{const u=new URL(v);return u.protocol==="https:"&&!u.username&&!u.password&&!u.port?u.href:null;}catch{return null;}};
 const url=safe(e.sourceUrl);if(!url)return null;
 const artist=e.isFestival&&typeof e.festivalName==="string"&&e.festivalName?e.festivalName:e.lineup[0];
 return {id:"rec-"+e.source+"-"+id,source:e.source,sourceId:id,artist,
  lineup:[...e.lineup],supportingArtists:e.isFestival?[]:e.lineup.slice(1),date:e.date,
  venue:e.venue,city:e.city,country:typeof e.country==="string"?e.country:null,
  isFestival:e.isFestival===true,...(e.isFestival?{festivalName:artist,endDate:e.endDate}:{}),
  time:null,sourceUrl:url,ticketUrl:safe(e.ticketUrl),image:safe(e.image),
  match:{score:0,label:"Added by you",matchedBy:"manual"},
  manualSearch:{artist:"",place:"",checkedAt:e.checkedAt,addedAt:now}};
}
export function availablePrivateSuggestions(events,states,hiddenIds=[]){
 const hidden=new Set(hiddenIds),seen=new Set(),available=[],passed=[];
 for(const event of events){
   const record=publicSuggestionRecord(event);if(!record||seen.has(record.id)||concertSearchState(record,states))continue;
   seen.add(record.id);
   (hidden.has(record.id)?passed:available).push({event,record});
 }
 return {available,passed};
}

// Private ranked cards are display-only. Their publicRecord is an explicit
// allowlist, not a spread of the private match or the selected seed.
export function privateDeckCard(event,record=publicSuggestionRecord(event)){
 if(!record)return null;
 const {manualSearch,match,...display}=record;
 return {...display,endDate:event.endDate,checkedAt:event.checkedAt,privateDiscovery:true,publicRecord:record,
   match:{...event.match},matchedArtists:[...(event.match?.matchedArtists||[])]};
}
export function mergePrivateDeck(queue,events,states,hiddenIds=[],pendingIds=[]){
 const hidden=new Set([...hiddenIds,...pendingIds]);
 const publicQueue=queue.filter(c=>!c.privateDiscovery);
 const suppressed=publicQueue.filter(c=>hidden.has(c.id));
 const existing=publicQueue.filter(c=>!hidden.has(c.id));
 const {available}=availablePrivateSuggestions(events,{...states,recommendations:existing},[...hidden]);
 const next=available.map(({event,record})=>privateDeckCard(event,record));
 const ordered=[];
 for(const c of queue){
   if(hidden.has(c.id))continue;
   if(!c.privateDiscovery){ordered.push(c);continue;}
   const i=next.findIndex(n=>n.id===c.id);
   if(i>=0)ordered.push(next.splice(i,1)[0]);
 }
 for(const c of next)if(!ordered.some(x=>sameSearchConcert(x,c)))ordered.push(c);
 return {queue:ordered,suppressed};
}
export function privatePassedRecords(catalogue,hiddenIds,today){
 const hidden=new Set(hiddenIds),seen=new Set(),rows=[];
 for(const e of catalogue.events||[]){
   const r=publicSuggestionRecord(e);
   if(!r||!hidden.has(r.id)||seen.has(r.id)||e.endDate<today)continue;
   seen.add(r.id);rows.push({...r,endDate:e.endDate,privateDiscovery:true});
 }
 return rows.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
}
