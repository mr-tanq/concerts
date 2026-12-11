// Read-only calibration for Spotify's estimated start times. Never creates
// approvals, combines source groups or assumes a calibrated tolerance.
import { bindVaultSnapshot, vaultSnapshotSql, newReviewLedger, replayVaultReview } from "./vault-review.mjs";
import { identityReview } from "./identity-review.mjs";

const compare=(a,b)=>a<b?-1:a>b?1:0;
const bounds=[0,1000,2000,5000,10000,30000,60000,120000];
const emptyHistogram=()=>Object.fromEntries(bounds.map(x=>[String(x),0]));
function lowerBound(a,t){
  let lo=0,hi=a.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(a[mid].startMs<t)lo=mid+1;else hi=mid;}
  return lo;
}
function bucket(hist,ms){hist[String(bounds.find(x=>ms<=x))]++;}
function eligible(r){
  return r.committed===true&&r.content==="music"&&r.recordingId!==null&&
    Number.isSafeInteger(r.startMs)&&r.excluded===false&&r.duplicateSuspect===false&&
    [r.skipped,r.offline,r.privateSession].every(x=>x===null||x===false);
}
export function spotifyCalibration(snapshot,ownerId){
  const {rows}=bindVaultSnapshot(snapshot,ownerId);
  const spotify=rows.filter(r=>r.source==="spotify_extended");
  // Unknown/offline Spotify status is NOT equivalent to verified online.
  const online=spotify.filter(r=>eligible(r)&&r.offline===false);
  const reports={};
  for(const other of ["companion","lastfm_export"]){
    const target=rows.filter(r=>r.source===other&&eligible(r));
    const edges=[],degree=new Map();
    const histogram=emptyHistogram(),uniqueHistogram=emptyHistogram();
    const inc=k=>degree.set(k,(degree.get(k)??0)+1);
    // Include comparable ineligible neighbors for conservative ambiguity.
    const allTarget=rows.filter(r=>r.source===other&&r.recordingId!==null&&Number.isSafeInteger(r.startMs));
    const allIndex=new Map();
    for(const r of allTarget){
      if(!allIndex.has(r.recordingId))allIndex.set(r.recordingId,[]);
      allIndex.get(r.recordingId).push(r);
    }
    for(const rs of allIndex.values())rs.sort((a,b)=>a.startMs-b.startMs||compare(a.id,b.id));
    let examined=0;
    for(const s of spotify){
      if(s.recordingId===null||!Number.isSafeInteger(s.startMs))continue;
      const rs=allIndex.get(s.recordingId)??[];
      for(let i=lowerBound(rs,s.startMs-120000);i<rs.length&&rs[i].startMs<=s.startMs+120000;i++){
        if(++examined>1000000)throw new Error("lde_spotify_calibration_candidate_limit");
        const r=rs[i];inc(s.id);inc(r.id);
        if(!eligible(s)||s.offline!==false||!eligible(r))continue;
        const ms=Math.abs(s.startMs-r.startMs);
        edges.push({s:s.id,r:r.id,ms});bucket(histogram,ms);
      }
    }
    let reciprocalUnique=0;
    for(const e of edges)if(degree.get(e.s)===1&&degree.get(e.r)===1){
      reciprocalUnique++;bucket(uniqueHistogram,e.ms);
    }
    reports[other]={eligibleOther:target.length,candidatePairs:edges.length,reciprocalUnique,
      ambiguousPairs:edges.length-reciprocalUnique,absoluteDeltaMsUpperBounds:histogram,
      reciprocalUniqueDeltaMsUpperBounds:uniqueHistogram};
  }
  return {spotifyRows:spotify.length,eligibleOnline:online.length,
    excludedOrUnknown:spotify.length-online.length,calibrated:false,automaticApprovals:0,reports};
}

// The snapshot and provider evidence share a single MVCC statement.
export function packageReviewSql(ownerId){
  const snap=vaultSnapshotSql(ownerId).trim().replace(/;$/,"");
  return "with snapshot as ("+snap+"), tracks as materialized ("+
    "select distinct st.id::text as id,st.owner_id::text as \"ownerId\",st.source_kind::text as source,"+
    "r.id::text as \"recordingId\",a.norm_key as \"artistNorm\",r.norm_key as \"trackNorm\",st.provider_uri as \"providerUri\" "+
    "from lde.source_tracks st join lde.recordings r on r.id=st.recording_id and r.owner_id=st.owner_id "+
    "join lde.artists a on a.id=r.artist_id and a.owner_id=st.owner_id "+
    "where st.owner_id='"+ownerId+"'::uuid and st.source_kind in ('companion','lastfm_export','spotify_extended') "+
    "and exists(select 1 from lde.observations o join lde.import_batches b on b.id=o.batch_id and b.owner_id=o.owner_id "+
    "and b.status='committed' where o.owner_id=st.owner_id and o.source_track_id=st.id and o.content='music') "+
    "order by id limit 400001) "+
    "select jsonb_build_object('snapshot',(select * from snapshot),'tracks',coalesce((select jsonb_agg(to_jsonb(t) order by t.id) from tracks t),'[]'::jsonb));";
}

export function packageReview(data,ownerId,aliases=[]){
  if(!data||!data.snapshot||!Array.isArray(data.tracks))throw new Error("lde_package_invalid_input");
  const calibration=spotifyCalibration(data.snapshot,ownerId);
  const identity=identityReview(data.tracks,ownerId,aliases);
  const categories={};
  for(const c of identity.candidates)categories[c.category]=(categories[c.category]??0)+1;
  const preview=replayVaultReview(data.snapshot,ownerId,newReviewLedger(data.snapshot,ownerId));
  const matchCategories={};
  for(const c of preview.candidates)matchCategories[c.category]=(matchCategories[c.category]??0)+1;
  return {mode:"compare-only",identity:{sourceTracks:identity.trackCount,recordings:identity.recordingCount,
    explicitAliases:identity.aliasCount,internalConflicts:identity.conflicts.length,categories},
    companionLastfm:{observationCount:preview.observationCount,categories:matchCategories,automaticApprovals:0},
    spotify:calibration,activation:false};
}
