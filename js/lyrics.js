// Prefer verified timed lyrics. Plain lyrics are an explicitly unsynced
// fallback; timestamps are never invented from a song's length.
const cache=new Map(),pending=new Map();
const MAX_CACHE=100;
export const DURATION_TOLERANCE_SEC=2;
export const MAX_DURATION_DELTA_SEC=60;
const normalize=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[’‘]/g,"'").replace(/\s+/g,' ').trim();
export function cleanTrackTitle(value) {
  return String(value||'').trim()
    .replace(/\s*[-–—]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|official\s+(?:audio|video|music video))\s*$/i,'')
    .replace(/\s*[([]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|official\s+(?:audio|video|music video))\s*[)\]]\s*$/i,'').trim();
}
// Matching is looser than the request: a featured artist, a radio edit or
// a mono mix still has the song's words, so those labels are set aside when
// comparing. Live, acoustic and remix versions stay distinct, and duration
// still decides between versions.
const FEAT=String.raw`(?:feat\.?|ft\.?|featuring)`;
const SAME_WORDS=String.raw`(?:radio\s+edit|single\s+(?:version|edit)|album\s+version|edit|(?:mono|stereo)(?:\s+(?:version|mix))?|explicit(?:\s+version)?|clean(?:\s+version)?)`;
export function coreTitle(value) {
  let s=cleanTrackTitle(value),before;
  do {
    before=s;
    s=s.replace(new RegExp(String.raw`\s*[([]\s*(?:${FEAT}|with)\s+[^)\]]*[)\]]`,'gi'),'')
      .replace(new RegExp(String.raw`\s+[-–—]\s+${FEAT}\s+.*$`,'i'),'')
      .replace(new RegExp(String.raw`\s+${FEAT}\s+.*$`,'i'),'')
      .replace(new RegExp(String.raw`\s*[-–—]\s*${SAME_WORDS}\s*$`,'i'),'')
      .replace(new RegExp(String.raw`\s*[([]\s*${SAME_WORDS}\s*[)\]]\s*$`,'i'),'')
      .trim();
    s=cleanTrackTitle(s);
  } while(s&&s!==before);
  return s||String(value||'').trim();
}
/** The first credited artist: "A feat. B", "A & B", "A, B", "A x B" give "A". */
export function primaryArtist(value) {
  const s=String(value||'').trim();
  const first=s.split(new RegExp(String.raw`\s+(?:${FEAT}|x|vs\.?)\s+|\s*[&,;+]\s*`,'i'))[0].trim();
  return first||s;
}
// Greek and Latin spellings of one name meet in one key (Ανώριμοι ↔ Anorimoi).
const GREEK={α:'a',β:'v',γ:'g',δ:'d',ε:'e',ζ:'z',η:'i',θ:'th',ι:'i',κ:'k',λ:'l',μ:'m',ν:'n',ξ:'x',ο:'o',π:'p',ρ:'r',σ:'s',ς:'s',τ:'t',υ:'i',φ:'f',χ:'h',ψ:'ps',ω:'o'};
export function looseKey(value) {
  return normalize(value)
    .replace(/μπ/g,'b').replace(/ντ/g,'d').replace(/γ[κγ]/g,'g').replace(/αυ/g,'av').replace(/ευ/g,'ev').replace(/ου/g,'u')
    .replace(/[α-ω]/g,c=>GREEK[c]||c)
    .replace(/&/g,' and ')
    .replace(/ph/g,'f').replace(/[ck]h/g,'h').replace(/ou/g,'u').replace(/(?:oi|ei|ee)/g,'i').replace(/y/g,'i')
    .replace(/mp/g,'b').replace(/nt/g,'d').replace(/ck/g,'k').replace(/c/g,'k').replace(/ks/g,'x').replace(/[bw]/g,'v')
    .replace(/[^a-z0-9]/g,'').replace(/(.)\1+/g,'$1');
}
// The whole credit matches (in either alphabet), or only its first artist does.
// "A feat. B", "A, B", "A x B" are A with guests: A alone is the same artist.
// "A & B" or "A + B" may be one band's name, so that split stays lead-only.
const withoutGuests=s=>String(s||'').split(new RegExp(String.raw`\s+(?:${FEAT}|x|vs\.?)\s+|\s*[,;]\s*`,'i'))[0].trim()||String(s||'');
const fullArtist=(a,b)=>normalize(a)===normalize(b)||looseKey(a)===looseKey(b)||looseKey(withoutGuests(a))===looseKey(withoutGuests(b));
const leadArtist=(a,b)=>looseKey(primaryArtist(a))===looseKey(primaryArtist(b));
export function sameArtist(a,b) {
  if(!normalize(a)||!normalize(b))return false;
  return fullArtist(a,b)||leadArtist(a,b);
}
// Matched only by the first artist ("Simon & Garfunkel" ~ "Simon"): the
// length must also agree closely before such a result is used.
export const LEAD_ONLY_TOLERANCE_SEC=3;
export function sameTitle(a,b) {
  if(!normalize(a)||!normalize(b))return false;
  return normalize(cleanTrackTitle(a))===normalize(cleanTrackTitle(b))||looseKey(coreTitle(a))===looseKey(coreTitle(b));
}
export function cacheKey(artist,track,album,durationSec) {
  const dur=Number.isFinite(durationSec)&&durationSec>0?String(Math.round(durationSec)):'nodur';
  return `${normalize(artist)}::${normalize(track)}::${normalize(album)}::${dur}`;
}
export function parseLrc(value) {
  if(typeof value!=='string')return [];
  const lines=[],offset=Number(value.match(/\[offset:([+-]?\d+)\]/i)?.[1]||0);
  for(const raw of value.split(/\r?\n/)) {
    const stamps=[...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g)];
    if(!stamps.length||!raw.trimStart().startsWith(stamps[0][0]))continue;
    const text=raw.replace(/\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g,'').trim();
    if(!text)continue;
    for(const [,mm,ss,frac]of stamps)if(Number(ss)<60)lines.push({ms:Math.max(0,(Number(mm)*60+Number(ss))*1000+Number((frac||'0').padEnd(3,'0'))+offset),text});
  }
  return lines.sort((a,b)=>a.ms-b.ms);
}
function candidates(results,{artist,track,durationSec}) {
  if(!Array.isArray(results))return [];
  return results.filter(r=>r&&sameArtist(r.artistName,artist)&&sameTitle(r.trackName,track))
    .map(r=>({r,delta:Number.isFinite(Number(r.duration))&&Number(r.duration)>0&&Number.isFinite(durationSec)&&durationSec>0?Math.abs(Number(r.duration)-durationSec):Infinity}))
    .filter(x=>!Number.isFinite(x.delta)||x.delta<=MAX_DURATION_DELTA_SEC)
    .filter(x=>fullArtist(x.r.artistName,artist)||x.delta<=LEAD_ONLY_TOLERANCE_SEC)
    .sort((a,b)=>a.delta-b.delta).map(x=>x.r);
}
export function pickBestSyncedResult(results,signature) {
  return candidates(results,signature).find(r=>!r.instrumental&&parseLrc(r.syncedLyrics).length)||null;
}
const plain=value=>typeof value==='string'&&value.trim()&&value.length<=100000?value.trim():null;
async function fetchJson(url,timeout=6000) {
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout);
  try {
    const res=await fetch(url,{signal:controller.signal,headers:{Accept:'application/json'}});
    if(res.status===404)return null;
    if(!res.ok)throw Error(`HTTP ${res.status}`);
    return await res.json();
  }finally{clearTimeout(timer);}
}
const empty=status=>({lines:null,plainLyrics:null,source:null,status,instrumental:false});
// Lyrica adds extra providers without a local Worker.
export function pickLyricaResult(response,signature) {
  const data=response?.status==='success'?response.data:null;
  if(!data||data.hasTimestamps!==true||data.instrumental||
    !sameArtist(data.artist,signature.artist)||!sameTitle(data.title,signature.track))return null;
  const duration=Number(data.duration);
  if(!fullArtist(data.artist,signature.artist)&&!(Number.isFinite(duration)&&Number.isFinite(signature.durationSec)&&Math.abs(duration-signature.durationSec)<=LEAD_ONLY_TOLERANCE_SEC))return null;
  if(Number.isFinite(duration)&&duration>0&&Number.isFinite(signature.durationSec)&&signature.durationSec>0&&Math.abs(duration-signature.durationSec)>3)return null;
  const raw=data.timed_lyrics;
  if(!Array.isArray(raw)||raw.length<2||raw.length>5000)return null;
  const lines=[];let total=0,previous=-1;
  for(const line of raw) {
    if(!line||typeof line.text!=='string'||typeof line.start_time!=='number'||!Number.isFinite(line.start_time)||line.start_time<0||line.start_time<previous)return null;
    previous=line.start_time;
    const text=line.text.trim();if(!text)continue;
    total+=text.length;if(text.length>2000||total>100000)return null;
    if(Number.isFinite(signature.durationSec)&&signature.durationSec>0&&line.start_time>(signature.durationSec+10)*1000)return null;
    lines.push({ms:line.start_time,text});
  }
  if(lines.length<2||new Set(lines.map(line=>line.ms)).size<2)return null;
  return {lines,plainLyrics:null,source:'Lyrica',status:'synced',instrumental:false};
}
async function lookup({artist,track,album,durationSec}) {
  if(!normalize(artist)||!normalize(track))return empty('not-found');
  const signature={artist,track,durationSec},found=[];let failed=false;
  const attempt=async url=>{try{return await fetchJson(url);}catch{failed=true;return null;}};
  const fromSynced=r=>({lines:parseLrc(r.syncedLyrics),plainLyrics:null,source:'LRCLIB',status:'synced',instrumental:false});
  if(album&&Number.isFinite(durationSec)&&durationSec>0) {
    const params=new URLSearchParams({track_name:track,artist_name:artist,album_name:album,duration:String(Math.round(durationSec))});
    const hit=await attempt(`https://lrclib.net/api/get?${params}`);
    const verified=candidates([hit],signature)[0];
    if(verified){
      found.push(verified);
      if(verified.instrumental&&Math.abs(Number(verified.duration)-durationSec)<=DURATION_TOLERANCE_SEC)return {...empty('instrumental'),instrumental:true,source:'LRCLIB'};
      if(pickBestSyncedResult([verified],signature))return fromSynced(verified);
    }
  }
  // A failed exact lookup must not prevent the search endpoint or next source.
  const lead=primaryArtist(artist),core=coreTitle(track);
  const search=async query=>{
    const results=await attempt('https://lrclib.net/api/search?'+new URLSearchParams(query));
    found.push(...candidates(results,signature));
    return pickBestSyncedResult(found,signature);
  };
  // 1. The song as named. 2. Without featured artists or edit labels, asked together.
  // 3. Free text, artist and title. 4. Free text, title alone (a name spelt in
  // another alphabet still matches by looseKey; duration guards the version).
  let synced=await search({track_name:track,artist_name:artist});
  if(synced)return fromSynced(synced);
  const pairs=[];
  for(const title of [...new Set([cleanTrackTitle(track),core])])for(const name of [...new Set([artist,lead])])
    if(title&&name&&!(title===track&&name===artist))pairs.push({track_name:title,artist_name:name});
  if(pairs.length){
    await Promise.all(pairs.map(search));
    synced=pickBestSyncedResult(found,signature);
    if(synced)return fromSynced(synced);
  }
  for(const q of [...new Set([`${lead} ${core}`,core])]) {
    synced=await search({q});
    if(synced)return fromSynced(synced);
  }
  const instrumental=candidates(found,signature).find(r=>r.instrumental&&Number.isFinite(durationSec)&&Math.abs(Number(r.duration)-durationSec)<=DURATION_TOLERANCE_SEC);
  if(instrumental)return {...empty('instrumental'),instrumental:true,source:'LRCLIB'};
  try {
    const params=new URLSearchParams({artist:withoutGuests(artist),song:core,timestamps:'true',pass:'true',sequence:'4,5,3,7',fast:'true'});
    const response=await fetchJson('https://test-0k.onrender.com/lyrics/?'+params,10000);
    const extra=pickLyricaResult(response,signature);
    if(extra)return extra;
    if(response?.status==='error'&&response.error?.message!=='No lyrics found')failed=true;
  }catch{failed=true;}
  const bestPlain=candidates(found,signature).find(r=>!r.instrumental&&plain(r.plainLyrics));
  if(bestPlain)return {...empty('plain'),plainLyrics:plain(bestPlain.plainLyrics),source:'LRCLIB'};
  // lyrics.ovh is an artist/title API returning plain text, not timed LRC.
  // Keep live/remix/acoustic labels in the request; clean only metadata noise.
  const asks=[[artist,cleanTrackTitle(track)]];
  if(lead!==artist||core!==cleanTrackTitle(track))asks.push([lead,core]);
  let text=null;
  for(const [name,title] of asks) {
    const response=await attempt(`https://api.lyrics.ovh/v1/${encodeURIComponent(name)}/${encodeURIComponent(title)}`);
    text=plain(response?.lyrics);
    if(text)break;
  }
  return text?{...empty('plain'),plainLyrics:text,source:'lyrics.ovh'}:empty(failed?'unavailable':'not-found');
}
export async function getSyncedLyrics(signature,{force=false}={}) {
  const key=cacheKey(signature.artist,signature.track,signature.album,signature.durationSec),old=cache.get(key);
  if(!force&&old&&Date.now()<old.expires)return old.result;
  if(pending.has(key))return pending.get(key);
  const request=lookup(signature).then(result=>{
    const ttl=result.status==='unavailable'?30000:result.status==='not-found'?600000:1800000;
    cache.delete(key);cache.set(key,{result,expires:Date.now()+ttl});
    while(cache.size>MAX_CACHE)cache.delete(cache.keys().next().value);
    return result;
  }).finally(()=>pending.delete(key));
  pending.set(key,request);return request;
}
export function currentLine(lines,positionMs) {
  if(!Array.isArray(lines)||!Number.isFinite(positionMs)||positionMs<0)return null;
  let current=null;
  for(const line of lines){if(line.ms>positionMs)break;current=line;}
  return current?.text??null;
}
// The next line with words after the one sung now (blank pause lines skipped).
export function nextLine(lines,positionMs) {
  if(!Array.isArray(lines)||!Number.isFinite(positionMs)||positionMs<0)return null;
  for(const line of lines){if(line.ms>positionMs&&String(line.text??'').trim())return line.text;}
  return null;
}
export function _clearCache(){cache.clear();pending.clear();}
export function _cacheSize(){return cache.size;}
