import test from 'node:test';
import assert from 'node:assert/strict';
import {getSyncedLyrics,coreTitle,primaryArtist,sameArtist,sameTitle,pickLyricaResult,pickBestSyncedResult,parseLrc,cleanTrackTitle,currentLine,cacheKey,_clearCache} from '../js/lyrics.js';
const sig={artist:'Example Band',track:'Example Song',album:'Example Album',durationSec:180};
const record=(extra={})=>({artistName:sig.artist,trackName:sig.track,albumName:sig.album,duration:180,syncedLyrics:'[00:01.00]Example first line\n[00:02.00]Example second line',...extra});
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
function setup(t,handler){_clearCache();t.mock.method(globalThis,'fetch',handler);}
test('exact synced lyrics preserve playback line selection and do not call fallback',async t=>{
  const calls=[];setup(t,async u=>{calls.push(u);return json(record());});
  const r=await getSyncedLyrics(sig);assert.equal(r.status,'synced');assert.equal(currentLine(r.lines,1500),'Example first line');assert.equal(calls.length,1);
});
test('exact-endpoint outage still searches LRCLIB',async t=>{
  setup(t,async u=>u.includes('/api/get?')?json({},503):json([record()]));
  assert.equal((await getSyncedLyrics(sig)).status,'synced');
});
test('plain LRCLIB lyrics are retained, marked unsynced, and never assigned timestamps',async t=>{
  setup(t,async u=>{assert.ok(!u.includes('lyrics.ovh'));return json(u.includes('/api/search?')?[record({syncedLyrics:null,plainLyrics:'Example plain text'})]:record({syncedLyrics:null,plainLyrics:'Example plain text'}));});
  const r=await getSyncedLyrics(sig);assert.equal(r.status,'plain');assert.equal(r.lines,null);assert.equal(r.source,'LRCLIB');assert.equal(r.plainLyrics,'Example plain text');
});
test('lyrics.ovh is a plain-text fallback after LRCLIB misses',async t=>{
  const calls=[];setup(t,async u=>{calls.push(u);return u.includes('lyrics.ovh')?json({lyrics:'Example fallback text'}):json(null,404);});
  const r=await getSyncedLyrics(sig);assert.equal(r.source,'lyrics.ovh');assert.equal(r.lines,null);assert.equal(r.status,'plain');assert.ok(calls.at(-1).endsWith('/Example%20Band/Example%20Song'));
});
test('remaster metadata is cleaned while live, acoustic and remix identities remain distinct',()=>{
  assert.equal(cleanTrackTitle('Example Song - 2011 Remaster'),'Example Song');
  assert.equal(cleanTrackTitle('Example Song (Remastered 2011)'),'Example Song');
  for(const suffix of [' - Live',' (Acoustic)',' - Remix',' - Radio Edit'])assert.equal(cleanTrackTitle('Example Song'+suffix),'Example Song'+suffix);
  assert.equal(pickBestSyncedResult([record({trackName:'Example Song - Live'})],sig),null);
  assert.equal(pickBestSyncedResult([record({artistName:'Other Band'})],sig),null);
});
test('duration and album stay in cache identity; incompatible versions are rejected',()=>{
  assert.notEqual(cacheKey('a','b','c',180),cacheKey('a','b','c',300));
  assert.notEqual(cacheKey('a','b','c',180),cacheKey('a','b','d',180));
  assert.equal(pickBestSyncedResult([record({duration:400})],sig),null);
  assert.equal(pickBestSyncedResult([record({duration:185}),record({duration:180})],sig).duration,180);
});
test('malformed LRC is not treated as successfully synced',async t=>{
  setup(t,async u=>u.includes('lyrics.ovh')?json({lyrics:'Example fallback text'}):json(u.includes('/api/get?')?record({syncedLyrics:'No timestamps'}):[record({syncedLyrics:'[00:99.00]Invalid time'})]));
  assert.equal((await getSyncedLyrics(sig)).status,'plain');
});
test('LRC supports repeated timestamps, offsets and fractional precision',()=>{
  assert.deepEqual(parseLrc('[offset:-100]\n[00:01.2][00:02.345]Example line'),[{ms:1100,text:'Example line'},{ms:2245,text:'Example line'}]);
  assert.equal(currentLine([{ms:0,text:'test'}],undefined),null);assert.equal(currentLine([{ms:0,text:'test'}],NaN),null);
});
test('confirmed instrumental is explicit and does not search another provider',async t=>{
  setup(t,async()=>json(record({instrumental:true,syncedLyrics:null})));
  const r=await getSyncedLyrics(sig);assert.equal(r.status,'instrumental');assert.equal(r.instrumental,true);
});
test('concurrent requests share one lookup and successful results are cached',async t=>{
  let count=0;setup(t,async()=>{count++;return json(record());});
  const [a,b]=await Promise.all([getSyncedLyrics(sig),getSyncedLyrics(sig)]);assert.deepEqual(a,b);assert.equal(count,1);
  await getSyncedLyrics(sig);assert.equal(count,1);await getSyncedLyrics(sig,{force:true});assert.equal(count,2);
});
test('network failures are temporary, misses expire, and Retry bypasses cache',async t=>{
  let now=1e12,calls=0;setup(t,async()=>{calls++;throw Error('offline');});t.mock.method(Date,'now',()=>now);
  assert.equal((await getSyncedLyrics(sig)).status,'unavailable');const first=calls;
  await getSyncedLyrics(sig);assert.equal(calls,first);now+=31000;await getSyncedLyrics(sig);assert.ok(calls>first);
});
test('a confirmed miss differs from source failure and invalid input makes no requests',async t=>{
  let calls=0;setup(t,async()=>{calls++;return json(null,404);});
  assert.equal((await getSyncedLyrics(sig)).status,'not-found');const first=calls;
  await getSyncedLyrics({...sig,artist:''});assert.equal(calls,first);
});

test('Lyrica adds timed lyrics after LRCLIB misses and before plain fallback',async t=>{
  const calls=[];setup(t,async u=>{
    calls.push(u);
    if(u.includes('onrender.com'))return json({status:'success',data:{artist:sig.artist,title:sig.track,hasTimestamps:true,source:'netease',timed_lyrics:[{start_time:1000,text:'Example one'},{start_time:2000,text:'Example two'}]}});
    return json(u.includes('/api/search?')?[record({syncedLyrics:null,plainLyrics:'Example plain'})]:record({syncedLyrics:null,plainLyrics:'Example plain'}));
  });
  const result=await getSyncedLyrics(sig);
  assert.equal(result.source,'Lyrica');assert.equal(currentLine(result.lines,1500),'Example one');
  const url=new URL(calls.at(-1));assert.equal(url.searchParams.get('sequence'),'4,5,3,7');assert.equal(url.searchParams.get('timestamps'),'true');
  const count=calls.length;await getSyncedLyrics(sig);assert.equal(calls.length,count);
});
test('Lyrica validates identity, version, duration and real numeric timestamps',()=>{
  const data={artist:sig.artist,title:sig.track,hasTimestamps:true,timed_lyrics:[{start_time:0,text:'Example one'},{start_time:1000,text:'Example two'}]};
  const pick=extra=>pickLyricaResult({status:'success',data:{...data,...extra}},sig);
  assert.equal(pick({}).source,'Lyrica');
  for(const extra of [{artist:'Cover Band'},{title:sig.track+' (Live)'},{duration:200},{hasTimestamps:false},{timed_lyrics:[{start_time:'0',text:'Wrong'},{start_time:1000,text:'Example'}]},{timed_lyrics:[{start_time:2000,text:'Wrong'},{start_time:1000,text:'Order'}]},{timed_lyrics:[{start_time:0,text:'Wrong'},{start_time:999000,text:'Version'}]},{timed_lyrics:[{start_time:0,text:'Wrong'},{start_time:0,text:'Untimed'}]}])assert.equal(pick(extra),null);
  assert.equal(pickLyricaResult({status:'error',data},sig),null);
});
test('Lyrica errors preserve plain LRCLIB lyrics',async t=>{
  setup(t,async u=>{
    if(u.includes('onrender.com'))throw Error('offline');
    return json(u.includes('/api/search?')?[record({syncedLyrics:null,plainLyrics:'Example plain'})]:record({syncedLyrics:null,plainLyrics:'Example plain'}));
  });
  const result=await getSyncedLyrics(sig);assert.equal(result.source,'LRCLIB');assert.equal(result.status,'plain');
});
test('Lyrica failure does not prevent lyrics.ovh fallback',async t=>{
  setup(t,async u=>u.includes('onrender.com')?json({},503):u.includes('lyrics.ovh')?json({lyrics:'Example plain'}):json(null,404));
  const result=await getSyncedLyrics(sig);assert.equal(result.source,'lyrics.ovh');assert.equal(result.lines,null);
});
test('Lyrica confirmed misses differ from unavailable service',async t=>{
  let unavailable=false;setup(t,async u=>u.includes('onrender.com')?json(unavailable?{}:{status:'error',error:{message:'No lyrics found'}},unavailable?503:200):json(null,404));
  assert.equal((await getSyncedLyrics(sig)).status,'not-found');
  unavailable=true;assert.equal((await getSyncedLyrics(sig,{force:true})).status,'unavailable');
});
test('Lyrica HTML errors and plain-only results never become synced lyrics',async t=>{
  setup(t,async u=>u.includes('onrender.com')?new Response('<html>Unavailable</html>'):u.includes('lyrics.ovh')?json({lyrics:'Example plain'}):json(null,404));
  assert.equal((await getSyncedLyrics(sig)).status,'plain');
  assert.equal(pickLyricaResult({status:'success',data:{artist:sig.artist,title:sig.track,hasTimestamps:false,lyrics:'Example plain'}},sig),null);
});

// Wider matching: guests, edit labels and Greek/Latin spellings. Synthetic names only.
test('featured artists and edit labels are set aside when matching, versions are not',()=>{
  assert.equal(coreTitle('Example Song (feat. Guest Singer) - Radio Edit'),'Example Song');
  assert.equal(coreTitle('Example Song [Mono]'),'Example Song');
  assert.equal(coreTitle('Example Song - Single Version'),'Example Song');
  for(const kept of ['Example Song - Live','Example Song (Acoustic)','Example Song - Remix'])assert.equal(coreTitle(kept),kept);
  assert.equal(primaryArtist('Example Band feat. Guest Singer'),'Example Band');
  assert.equal(primaryArtist('Example Band, Second Act'),'Example Band');
  const guest={...sig,artist:'Example Band feat. Guest Singer',track:'Example Song (feat. Guest Singer)'};
  assert.ok(pickBestSyncedResult([record()],guest));
  assert.equal(pickBestSyncedResult([record({trackName:'Example Song - Live'})],guest),null);
});
test('Greek and Latin spellings of a name match; different names do not',()=>{
  assert.ok(sameArtist('Παράδειγμα Μπάντα','Paradeigma Banta'));
  assert.ok(sameTitle('Αποβλάκωσις','Apovlakosis'));
  assert.ok(!sameArtist('Example Band','Other Band'));
  assert.ok(pickBestSyncedResult([record({artistName:'Παράδειγμα Μπάντα',trackName:'Τραγούδι'})],{artist:'Paradeigma Banta',track:'Tragoudi',durationSec:180}));
});
test('a match on the first of several artists needs the same length',()=>{
  const duo={artist:'Example & Partner',track:'Example Song',durationSec:180};
  assert.ok(pickBestSyncedResult([record({artistName:'Example',duration:181})],duo));
  assert.equal(pickBestSyncedResult([record({artistName:'Example',duration:200})],duo),null);
  assert.equal(pickBestSyncedResult([record({artistName:'Example',duration:undefined})],{...duo,durationSec:undefined}),null);
});
test('LRCLIB is asked again without guests and edit labels, then by free text',async t=>{
  const asked=[];
  const guest={artist:'Example Band feat. Guest Singer',track:'Example Song - Radio Edit',durationSec:180};
  setup(t,async u=>{
    const q=new URL(u).searchParams;asked.push(Object.fromEntries(q));
    if(u.includes('/api/search?')&&q.get('track_name')==='Example Song'&&q.get('artist_name')==='Example Band')return json([record()]);
    return json([]);
  });
  const r=await getSyncedLyrics(guest);assert.equal(r.status,'synced');assert.equal(r.source,'LRCLIB');
  assert.deepEqual(asked[0],{track_name:guest.track,artist_name:guest.artist});
});
test('free text search by title finds a name spelt in another alphabet',async t=>{
  const asked=[];
  setup(t,async u=>{
    const q=new URL(u).searchParams;asked.push(Object.fromEntries(q));
    if(q.get('q')==='Τραγούδι')return json([record({artistName:'Παράδειγμα Μπάντα',trackName:'Τραγούδι'})]);
    return json([]);
  });
  const r=await getSyncedLyrics({artist:'Paradeigma Banta',track:'Τραγούδι',durationSec:180});
  assert.equal(r.status,'synced');
  assert.deepEqual(asked.filter(a=>a.q).map(a=>a.q),['Paradeigma Banta Τραγούδι','Τραγούδι']);
});
test('lyrics.ovh is asked again with the first artist and the core title',async t=>{
  const calls=[];setup(t,async u=>{calls.push(u);return u.includes('lyrics.ovh')&&u.endsWith('/Example%20Band/Example%20Song')?json({lyrics:'Example fallback text'}):json(null,404);});
  const r=await getSyncedLyrics({artist:'Example Band feat. Guest Singer',track:'Example Song (feat. Guest Singer)',durationSec:180});
  assert.equal(r.source,'lyrics.ovh');assert.equal(calls.filter(u=>u.includes('lyrics.ovh')).length,2);
});
