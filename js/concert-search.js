import { getGithubConfig, getFile, putFile, isConflictError } from './github-api.js';
import { validateSearchRequest, isFestivalBrowse } from './concert-search-model.js?v=festival-browse-20261031';
import { searchLocation, countryCode, countryName } from './concert-countries.js?v=world-search-20261012';
const REQUEST_PATH = 'data/concert-search-request.json';
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
export async function submitConcertSearch(config, request) {
  validateSearchRequest(request);
  for (let attempt=0; attempt<4; attempt++) {
    let sha;
    try { sha=(await getFile(config,REQUEST_PATH)).sha; } catch(error) { if(error.status !== 404) throw error; }
    try { await putFile(config,REQUEST_PATH,request,sha,`chore: search concerts ${request.id} (app)`); return; }
    catch(error) { if (!isConflictError(error) || attempt===3) throw error; await delay(250*(attempt+1)); }
  }
}
export async function readConcertSearch(config, id) {
  const {json} = await getFile(config,`data/concert-search-results/${id}.json`);
  if (json.requestId !== id || !['complete','error'].includes(json.status)) throw new Error('Unexpected search result. Please try again.');
  return json;
}
const safeLink = value => { try { const u=new URL(value); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; } };

export function openConcertSearch({ button, stateFor, addConcert, showDeciding, connect, privateSearch, api = { submit:submitConcertSearch, read:readConcertSearch }, pollMs = 7000, timeoutMs = 600000 }) {
  const config = getGithubConfig();
  if (!config) { connect(); return; }
  if (document.querySelector('dialog.concert-search')) return;
  const storageKey = `lm_concert_search:${config.owner}/${config.repo}`;
  const dialog = document.createElement('dialog'); dialog.className='concert-search';
  dialog.setAttribute('aria-labelledby','concert-search-title');
  dialog.innerHTML = `<div class="concert-search-head"><p class="whisper">Find a concert</p><button type="button" class="concert-search-close" aria-label="Close concert search">×</button></div>
    <h2 id="concert-search-title">Something missing?</h2>
    <p class="footnote">Find a show and add it to Deciding. You can choose Going or Pass afterwards.</p>
    <form class="concert-search-form">
      <div class="field"><label for="concert-search-artist">Artist, band or festival (optional)</label><input id="concert-search-artist" name="artist" minlength="2" maxlength="100" placeholder="Groundation, Roadburn…" autocomplete="off"></div>
      <div class="field"><label for="concert-search-place">Country, venue or city (optional)</label><input id="concert-search-place" name="place" minlength="2" maxlength="120" placeholder="Worldwide (default), Greece…" autocomplete="off" aria-describedby="concert-search-scope"></div>
      <p id="concert-search-scope" class="footnote">Artist or festival name: search worldwide. Type “festival” or “φεστιβάλ” to browse festivals in your chosen location. Location only: match your listening in the Netherlands and Belgium. For cities abroad, enter e.g. Athens, Greece.</p>
      <button type="submit" class="plain-act">Search</button>
    </form>
    <p class="concert-search-status footnote" role="status" aria-live="polite"></p>
    <div class="concert-search-results"></div>
    <button type="button" class="plain-act concert-search-deciding" hidden>Go to Deciding →</button>`;
  document.body.appendChild(dialog);
  const form=dialog.querySelector('form'), artist=form.elements.artist, place=form.elements.place;
  const submit=form.querySelector('[type="submit"]'), status=dialog.querySelector('[role="status"]'), results=dialog.querySelector('.concert-search-results'), deciding=dialog.querySelector('.concert-search-deciding');
  let generation=0, closed=false, busyAdding=false, wake=null, timer=null, privateCurrent=null;
  const stopPoll=()=>{generation++;clearTimeout(timer);wake?.();wake=null;};
  const pause=()=>new Promise(resolve=>{wake=resolve;timer=setTimeout(()=>{wake=null;resolve();},pollMs);});
  const remember = value=>{ try {localStorage.setItem(storageKey,JSON.stringify(value));} catch {} };
  const say=(text,bad=false)=>{status.textContent=text;status.classList.toggle('bad',bad);};
  const node=(tag,text,cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n;};
  function showResults(result, request) {
    results.replaceChildren(); results.setAttribute('aria-busy','false');
    if (result.status==='error') {say(result.message || 'Search could not finish. Please try again.',true);return;}
    const concerts=Array.isArray(result.concerts) ? result.concerts : [];
    const location = searchLocation(request.place), scope = !location.place && !location.country ? ' worldwide' : location.country ? ` in ${location.label}` : '';
    say(concerts.length ? `${concerts.length} ${concerts.length===1?'show':'shows'} found${scope}. Choose the date and venue you want.` : `No verified matches found${scope} in the checked date range. Try the full artist name${request.place ? ' or another country, venue or city' : ''}.`);
    if(isFestivalBrowse(request.artist)) say(concerts.length ? `${concerts.length} ${concerts.length===1?'festival':'festivals'} found${scope}. Choose one to add to Deciding.` : `No verified festivals found${scope} in the checked date range. Try another location or festival name.`);
    if (!request.artist) say(concerts.length ? `${concerts.length} shows matched to your listening in ${request.place}.` : result.status==='partial' ? `No matches in the available results for ${request.place}. Discovery coverage is incomplete.` : `No verified matches in this focused search for ${request.place}. Try another location or a specific artist.`);
    if (!concerts.length && result.coverage?.unavailable) say('The concert sources could not be checked. Please try again.',true);
    if (result.coverage?.startDate && result.coverage?.endDate) results.appendChild(node('p',`Dates checked: ${result.coverage.startDate} → ${result.coverage.endDate}.`,'footnote'));
    const warnings = Array.isArray(result.warnings) ? result.warnings.filter(w => typeof w === 'string' && w.trim()) : [];
    if (warnings.length) {
      if(!request.artist&&result.coverage?.mode==="private-catalogue"){
        for(const warning of warnings)results.appendChild(node('p',warning,'footnote'));
      }else{
        console.warn('Concert search coverage', warnings);
        results.appendChild(node('p', 'Some concerts may be missing from these results.', 'footnote'));
      }
    }
    for (const c of concerts) {
      const row=node('div','','concert-search-result');
      row.append(node('h3',c.artist),node('p',`${c.venue} · ${c.city}${countryCode(c.country) && countryCode(c.country)!=='NL' ? ` · ${countryName(c.country)}` : ''}`,'footnote'));
      if (!request.artist && c.match?.reason) row.appendChild(node('p',c.match.reason,'footnote'));
      if (c.supportingArtists?.length) row.appendChild(node('p',`With ${c.supportingArtists.join(' · ')}`,'footnote'));
      const formatDate=value=>{const date=new Date(`${value}T12:00:00Z`);return Number.isFinite(date.getTime())?new Intl.DateTimeFormat('en-GB',{weekday:'short',day:'2-digit',month:'short',year:'numeric',timeZone:'UTC'}).format(date):value;};
      const period=formatDate(c.date)+(c.isFestival&&c.endDate&&c.endDate!==c.date?' → '+formatDate(c.endDate):'');
      row.appendChild(node('p',period,'concert-search-date'));
      if(c.isFestival) {
        const matches=c.matchedArtists || c.match?.matchedArtists || [];
        row.appendChild(node('p',matches.length?`Festival · Your matches: ${matches.join(' · ')}`:c.lineup?.length?'Festival · Line-up on the source page':'Festival · Line-up not announced yet','footnote'));
      }
      const source=safeLink(c.officialUrl || c.sourceUrl);
      if (source) {const link=node('a',c.officialUrl || c.source==='official'?'Official event ↗':c.source==='songkick'?'Songkick ↗':c.source==='more'?'More.com ↗':c.source==='festivalinfo'?'Festivalinfo ↗':'Podiuminfo ↗','concert-search-source');link.href=source;link.target='_blank';link.rel='noopener noreferrer';row.appendChild(link);}
      const action=node('button',stateFor(c) || 'Add to Deciding','plain-act');action.type='button';action.disabled=!!stateFor(c);row.appendChild(action);
      if (action.textContent==='In Set aside') row.appendChild(node('p','You can bring this back from Set aside.','footnote'));
      action.addEventListener('click',async()=>{
        if (busyAdding) return;
        if(!request.artist&&!privateCurrent?.()){results.replaceChildren();say('Listening session changed. Search again.',true);return;}
        const current=stateFor(c);if(current){action.textContent=current;action.disabled=true;return;}
        busyAdding=true;submit.disabled=true;
        results.querySelectorAll('button').forEach(b=>b.disabled=true); action.textContent='Adding…';
        try {
          await addConcert({...c,manualSearch:{artist:request.artist,place:request.place,checkedAt:result.checkedAt,addedAt:new Date().toISOString()}});
          if(closed)return;
          action.textContent='Added to Deciding';deciding.hidden=false;say(`${c.artist} added. You can now choose Going or Pass.`);
          results.querySelectorAll('.concert-search-result').forEach((r,i)=>{const b=r.querySelector('button');b.disabled=!!stateFor(concerts[i]);if(b!==action && b.disabled)b.textContent=stateFor(concerts[i]);});
        } catch(error) {if(!closed){action.textContent=error.concertState || stateFor(c)||'Add to Deciding';say(error.message || 'Could not save this concert. Please try again.',true);results.querySelectorAll('.concert-search-result').forEach((r,i)=>r.querySelector('button').disabled=!!stateFor(concerts[i]));if(error.concertState)action.disabled=true;}}
        finally {busyAdding=false;submit.disabled=false;}
      });
      results.appendChild(row);
    }
  }
  async function poll(request, token) {
    const started=Date.now(); results.setAttribute('aria-busy','true');
    const location = searchLocation(request.place);
    say(`Checking concert sources${!location.place && !location.country ? ' worldwide' : location.country ? ` in ${location.label}` : ''}… This can take a few minutes. You can close this window and return to Add.`);
    while(!closed && generation===token && Date.now()-started<timeoutMs) {
      try {
        const result=await api.read(config,request.id);
        if(closed || generation!==token)return;
        remember({...request,result});showResults(result,request);return;
      } catch(error) {
        if(closed || generation!==token)return;
        if(error.status!==404){say(error.message || 'Could not retrieve the search. Try again.',true);results.setAttribute('aria-busy','false');return;}
      }
      await pause();
    }
    if(!closed && generation===token){results.setAttribute('aria-busy','false');say('The search is taking longer than expected. Reopen Add to check again, or start a new search.',true);}
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(busyAdding || !form.reportValidity())return;
    stopPoll();const token=generation, request={id:crypto.randomUUID(),artist:artist.value.trim(),place:place.value.trim(),requestedAt:new Date().toISOString()};
    try {validateSearchRequest(request);}catch(error){say(error.message,true);return;}
    submit.disabled=true;deciding.hidden=true;results.replaceChildren();say('Starting your search…');
    try {
      privateCurrent=null;
      delete dialog.dataset.privateSearch;
      if(!request.artist){
        dialog.dataset.privateSearch="true";
        if(typeof privateSearch!=="function")throw Error("Sign in to the Listening Vault first.");
        const personal=await privateSearch(request.place);
        if(closed||generation!==token||!personal.isCurrent())return;
        privateCurrent=personal.isCurrent;
        showResults(personal.result,request);
        return;
      }
      await api.submit(config,request);remember(request);
      if(closed || generation!==token)return;
      submit.disabled=false;submit.textContent='Search again';await poll(request,token);
    } catch(error) {if(!closed && generation===token)say(error.message || 'Could not start the search. Please try again.',true);}
    finally {if(!closed && generation===token)submit.disabled=false;}
  });
  dialog.querySelector('.concert-search-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('click',event=>{if(event.target===dialog){const b=dialog.getBoundingClientRect();if(event.clientX<b.left || event.clientX>b.right || event.clientY<b.top || event.clientY>b.bottom)dialog.close();}});
  dialog.addEventListener('close',()=>{closed=true;stopPoll();dialog.remove();if(button?.isConnected)button.focus({preventScroll:true});});
  deciding.addEventListener('click',()=>{dialog.close();showDeciding();});
  dialog.showModal();
  try {
    const previous=JSON.parse(localStorage.getItem(storageKey) || 'null');
    if(previous){validateSearchRequest(previous);artist.value=previous.artist;place.value=previous.place;if(previous.artist){if(previous.result)showResults(previous.result,previous);else void poll(previous,generation);}else{try{localStorage.removeItem(storageKey);}catch{}}}
  } catch {}
}
