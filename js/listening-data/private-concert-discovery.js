// Private owner-session view; never logs, persists or sends a match to GitHub.
// Only an explicit user-confirmed public event copy invokes the existing add flow.
import {rankVaultCatalogue} from "./vault-concert-ranking.js";
import {availablePrivateSuggestions} from "./private-concert-model.js";
const mountTokens=new WeakMap();
async function publicData(name){
 const response=await fetch(new URL("../../data/"+name,import.meta.url),{cache:"no-cache",credentials:"omit",signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error("catalogue_unavailable");
 return response.json();
}
export async function mountPrivateDiscovery(host,{data,states,today,addPublic,formatDate}){
 const token={};mountTokens.set(host,token);
 host.replaceChildren();
 const view=data.view,auth=data.auth,epoch=auth.epoch();
 if(data.mode!=="lde"||!auth.isSignedIn()||view?.sections?.timeline!=="lde")return;
 const current=()=>mountTokens.get(host)===token&&host.isConnected&&auth.isSignedIn()&&auth.epoch()===epoch&&data.view===view;
 const node=(tag,cls,txt)=>{const n=host.ownerDocument.createElement(tag);if(cls)n.className=cls;if(txt!=null)n.textContent=txt;return n;};
 const action=(txt,fn)=>{const b=node("button","plain-act",txt);b.type="button";b.addEventListener("click",fn);return b;};
 try{
  const [catalogue,config,entries,hidden]=await Promise.all([
   publicData("neutral-concert-catalogue.json"),publicData("config.json"),data.similarityEntries(),data.hiddenSuggestions()]);
  if(!current())return;
  if(!Array.isArray(entries)||!Array.isArray(hidden))throw Error("private_discovery_unavailable");
  if(Date.now()-Date.parse(catalogue.generatedAt)>48*3600000)throw Error("catalogue_outdated");
  const result=rankVaultCatalogue({catalogue,config,today,series:view.timeseries,similarityEntries:entries});
  let showPassed=false,limit=8;
  let hiddenIds=[...hidden];
  const draw=()=>{
   if(!current())return;
   const {available,passed}=availablePrivateSuggestions(result.events,states(),hiddenIds);
   host.replaceChildren();
   if(!available.length&&!passed.length)return;
   host.append(node("h2","discovery-quiet","For you"));
   const controls=node("div","act-row");
   if(passed.length)controls.append(action(showPassed?"Back to suggestions":"Passed ("+passed.length+")",()=>{showPassed=!showPassed;limit=8;draw();}));
   host.append(controls);
   const items=showPassed?passed:available;
   if(!items.length){host.append(node("p","footnote","Nothing new for now."));return;}
   for(const {event,record} of items.slice(0,limit)){
    const card=node("article","private-discovery-card");
    card.append(node("h3","",record.artist),node("p","footnote",formatDate(event.date)+" · "+event.venue+" · "+event.city));
    if(event.match.matchedBy==="similar")card.append(node("p","footnote","Because you listen to "+event.match.similarTo.join(", ")));
    else card.append(node("p","footnote","You play "+event.match.matchedArtists.join(", ")));
    const links=node("div","act-row"),link=node("a","plain-act","Event ↗");
    link.href=record.sourceUrl;link.target="_blank";link.rel="noopener noreferrer";link.referrerPolicy="no-referrer";
    links.append(link);
    const status=node("p","footnote");status.setAttribute("role","status");
    let busy=false;
    const pass=action(showPassed?"Bring back":"Pass",async()=>{
      if(busy||!current())return;
      busy=true;pass.disabled=true;add.disabled=true;
      const hide=!showPassed;
      try{
       const r=await data.hideSuggestion(record.id,event.endDate,hide);
       if(!current())return;
       if(r?.hidden!==hide)throw Error("not_saved");
       hiddenIds=hide?[...hiddenIds,record.id]:hiddenIds.filter(id=>id!==record.id);
       draw();
      }catch{if(current())status.textContent="Couldn't save. Try again.";}
      finally{busy=false;pass.disabled=false;add.disabled=false;}
    });
    const add=action("Add to Deciding",async()=>{
      if(busy||!current())return;
      // The private reason, rank and seed are never copied. Explicitly
      // explain the existing public repository persistence before transfer.
      if(!globalThis.confirm("Add this public event to your existing concert list? The event itself will be saved in the public repository, not your listening history or recommendation reason."))return;
      busy=true;pass.disabled=true;add.disabled=true;
      try{await addPublic(record);if(current())draw();}
      catch{if(current())status.textContent="Couldn't add the event. Check your connection.";}
      finally{busy=false;pass.disabled=false;add.disabled=false;}
    });
    links.append(pass,add);card.append(links,status);host.append(card);
   }
   if(items.length>limit)host.append(action("Show more",()=>{limit+=8;draw();}));
  };
  draw();
 }catch{if(current())host.replaceChildren(node("p","footnote","Personal suggestions aren't available right now."));}
}
