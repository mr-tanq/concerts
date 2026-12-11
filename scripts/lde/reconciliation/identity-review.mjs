// Private, read-only identity review. Existing Vault identity is never mutated.
// Provider IDs are evidence, not proof that differently titled versions are
// equivalent. Every proposed change requires an explicit owner decision.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const spotify=/^spotify:track:([A-Za-z0-9]{22})$/;
const id=x=>typeof x==="string"&&/^[1-9][0-9]*$/.test(x);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const key=(a,b)=>JSON.stringify([a,b]);
const fail=code=>{throw new Error(code);};

export function providerEvidence(uri){
  const out={spotify:null,trackMbid:null,artistMbid:null};
  if(typeof uri!=="string")return out;
  const sp=spotify.exec(uri);
  if(sp){out.spotify=sp[1];return out;}
  if(!uri.startsWith("mbid:"))return out;
  const parts=new Map();
  for(const field of uri.slice(5).split(";")){
    const [k,v,...rest]=field.split("=");
    if(rest.length||!["track","artist","album"].includes(k)||!uuid.test(v??"")||parts.has(k))
      return out;
    parts.set(k,v.toLowerCase());
  }
  out.trackMbid=parts.get("track")??null;
  out.artistMbid=parts.get("artist")??null;
  return out;
}

// Aliases are supplied by the owner as exact existing normalized keys. No
// hardcoded artist list, fuzzy matching, alias chains, or silent merges.
export function identityReview(tracks,ownerId,aliases=[]){
  if(typeof ownerId!=="string"||!uuid.test(ownerId)||!Array.isArray(tracks)||
     tracks.length>400000||!Array.isArray(aliases)||aliases.length>10000)
    fail("lde_identity_invalid_input");
  const owner=ownerId.toLowerCase(), byRecording=new Map(), seen=new Set(), artists=new Set();
  for(const row of tracks){
    if(!row||row.ownerId!==owner||!id(row.id)||seen.has(row.id)||
       !id(row.recordingId)||typeof row.artistNorm!=="string"||!row.artistNorm||
       typeof row.trackNorm!=="string"||!row.trackNorm||
       !["companion","lastfm_export","spotify_extended"].includes(row.source))
      fail("lde_identity_invalid_track");
    seen.add(row.id);artists.add(row.artistNorm);
    let r=byRecording.get(row.recordingId);
    if(!r){
      r={id:row.recordingId,artist:row.artistNorm,track:row.trackNorm,
        spotify:new Set(),trackMbid:new Set(),artistMbid:new Set(),sources:new Set()};
      byRecording.set(r.id,r);
    }
    if(r.artist!==row.artistNorm||r.track!==row.trackNorm)fail("lde_identity_inconsistent_recording");
    const e=providerEvidence(row.providerUri);
    for(const k of ["spotify","trackMbid","artistMbid"])if(e[k])r[k].add(e[k]);
    r.sources.add(row.source);
  }
  const alias=new Map();
  for(const a of aliases){
    if(!a||typeof a.from!=="string"||typeof a.to!=="string"||
       !artists.has(a.from)||!artists.has(a.to)||a.from===a.to||alias.has(a.from))
      fail("lde_identity_invalid_alias");
    alias.set(a.from,a.to);
  }
  for(const to of alias.values())if(alias.has(to))fail("lde_identity_alias_chain");
  const index=new Map(), candidates=new Map(), conflicts=[];
  const add=(k,r)=>{if(!index.has(k))index.set(k,[]);index.get(k).push(r);};
  for(const r of byRecording.values()){
    const internal=r.trackMbid.size>1||r.artistMbid.size>1;
    if(internal)conflicts.push({recordingId:r.id,reason:"conflicting_mbids"});
    for(const x of r.spotify)add(key("spotify",x),r);
    for(const x of r.trackMbid)add(key("track_mbid",x),r);
    add(key("strict",key(alias.get(r.artist)??r.artist,r.track)),r);
  }
  let examined=0;
  for(const [evidence,rs] of index){
    const type=JSON.parse(evidence)[0];
    for(let i=0;i<rs.length;i++)for(let j=i+1;j<rs.length;j++){
      if(++examined>1000000)fail("lde_identity_candidate_limit");
      const [a,b]=[rs[i],rs[j]].sort((x,y)=>cmp(x.id,y.id));
      const k=key(a.id,b.id);
      if(!candidates.has(k))candidates.set(k,{a,b,types:new Set()});
      candidates.get(k).types.add(type);
    }
  }
  const degree=new Map();
  for(const {a,b} of candidates.values()){
    degree.set(a.id,(degree.get(a.id)??0)+1);degree.set(b.id,(degree.get(b.id)??0)+1);
  }
  const result=[];
  for(const {a,b,types} of candidates.values()){
    const conflict=a.track!==b.track||new Set([...a.trackMbid,...b.trackMbid]).size>1||
      new Set([...a.artistMbid,...b.artistMbid]).size>1;
    const differentArtist=(alias.get(a.artist)??a.artist)!==(alias.get(b.artist)??b.artist);
    const category=conflict?"conflicting_identity":
      differentArtist?"artist_review":
      degree.get(a.id)!==1||degree.get(b.id)!==1?"ambiguous":
      "proposed_identity";
    result.push({recordingIds:[a.id,b.id],evidence:[...types].sort(),category});
  }
  result.sort((a,b)=>cmp(key(...a.recordingIds),key(...b.recordingIds)));
  conflicts.sort((a,b)=>cmp(a.recordingId,b.recordingId));
  return {trackCount:tracks.length,recordingCount:byRecording.size,aliasCount:alias.size,candidates:result,conflicts};
}
