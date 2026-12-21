import {getValidAccessToken,isSpotifyConnected} from './spotify-auth.js';

// Songs of the guide in typical running order. The guide only contains
// shows of this exact artist before the concert date (see buildSetlistGuide),
// so no other city, support act or festival act is mixed in.
export function playlistTrackNames(guide,artist) {
  if(!guide?.showCount||!artist)return [];
  const seen=new Set(),names=[];
  const songs=[...(guide.songs||[])].sort((a,b)=>(a.order??0)-(b.order??0));
  for(const song of songs) {
    const name=String(song?.name??'').trim().replace(/\s+/g,' '),key=name.toLowerCase();
    if(!name||seen.has(key))continue;
    seen.add(key);names.push(name);
  }
  return names;
}

// Songs of a played setlist in the order they were played (all sets and
// encores), each song once.
export function setlistTrackNames(sets) {
  const seen=new Set(),names=[];
  for(const set of Array.isArray(sets)?sets:[]) for(const song of Array.isArray(set?.songs)?set.songs:[]) {
    const name=String(song??'').trim().replace(/\s+/g,' '),key=name.toLowerCase();
    if(!name||seen.has(key))continue;
    seen.add(key);names.push(name);
  }
  return names;
}

export async function createSetlistPlaylist(names,artist,fetchImpl=fetch,{name,description}={}) {
  if(!names.length)throw new Error('No songs to add.');
  if(!isSpotifyConnected())throw new Error('Connect Spotify in the Mirror tab first.');
  const token=await getValidAccessToken();
  if(!token)throw new Error('Connect Spotify in the Mirror tab first.');
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const uris=[];
  // A song is a name (by `artist`) or {name, artist}, for a night with
  // several artists' setlists in one playlist.
  for(const item of names) {
    const name=typeof item==='string'?item:item?.name,by=typeof item==='string'?artist:item?.artist||artist;
    if(!name||!by)continue;
    const q=encodeURIComponent('track:'+name+' artist:'+by);
    const res=await fetchImpl('https://api.spotify.com/v1/search?q='+q+'&type=track&limit=1',{headers});
    if(!res.ok)throw new Error('Spotify search failed (HTTP '+res.status+').');
    const uri=(await res.json())?.tracks?.items?.[0]?.uri;
    if(uri&&!uris.includes(uri))uris.push(uri);
  }
  if(!uris.length)throw new Error('No songs found on Spotify.');
  const created=await fetchImpl('https://api.spotify.com/v1/me/playlists',{method:'POST',headers,body:JSON.stringify({name:name||artist+' – probable setlist',description:description||'Songs from recent '+artist+' setlists.',public:false})});
  if(created.status===403)throw new Error('Reconnect Spotify in the Mirror tab to allow playlist creation.');
  if(!created.ok)throw new Error('Could not create playlist (HTTP '+created.status+').');
  const playlist=await created.json();
  const added=await fetchImpl('https://api.spotify.com/v1/playlists/'+encodeURIComponent(playlist.id)+'/tracks',{method:'POST',headers,body:JSON.stringify({uris})});
  if(!added.ok)throw new Error('Could not add songs (HTTP '+added.status+').');
  return {url:playlist.external_urls?.spotify||null,added:uris.length};
}
