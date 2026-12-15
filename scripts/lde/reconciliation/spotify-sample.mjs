// Local only. Assignments come from the staged engine's actual evidence.
// Sampling never creates decisions or changes the matching window.
import { randomInt } from "node:crypto";
import { createInterface } from "node:readline/promises";

export const strata = ["lastfm","companion","triple","ambiguous","repeat","offline","video","negative",
  "endOnly","competingAnchors","partial","startAligned"];

// Rows are already sorted by recording and estimated start. Index actual
// Spotify ends separately. A long song can end outside the ten-minute sample.
function around(sorted, time) {
  let lo=0, hi=sorted.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1;
    if (sorted[mid].time<time-2000) lo=mid+1;
    else hi=mid;
  }
  const found=[];
  for(let i=lo;i<sorted.length && sorted[i].time<=time+2000;i++) found.push(sorted[i].row);
  return found;
}

export function sampleCases(rows, videoKeys, limit = 8) {
  const pools = Object.fromEntries(strata.map(k => [k, []]));
  const counts = Object.fromEntries(strata.map(k => [k, 0]));
  function offer(k, item) {
    item.strata.push(k);
    const n = ++counts[k];
    const j = n <= limit ? n-1 : randomInt(n);
    if (j < limit) pools[k][j] = item;
  }
  let endOfGroup=0, ends, stamps;
  for (let i=0; i<rows.length; i++) {
    const s = rows[i];
    if(i===endOfGroup){
      ends=[]; stamps=[];
      while(endOfGroup<rows.length && rows[endOfGroup].rec===s.rec){
        const row=rows[endOfGroup++];
        if(row.src==="spotify_extended" && row.end!=null) ends.push({time:row.end,row});
        if(row.src==="lastfm_export") stamps.push({time:row.t,row});
      }
      ends.sort((a,b)=>a.time-b.time);
    }
    if (s.src !== "spotify_extended") continue;
    const nearby = new Set();
    for (const step of [-1,1]) {
      for (let j=i+step; rows[j]?.rec === s.rec && Math.abs(rows[j].t-s.t)<=600000; j+=step)
        nearby.add(rows[j]);
    }
    const atEnd=s.end==null?[]:around(stamps,s.end);
    for(const f of atEnd) nearby.add(f);
    const others = [...nearby].filter(x=>x.src==="companion" || x.src==="lastfm_export")
      .sort((a,b)=>Math.abs(a.t-s.t)-Math.abs(b.t-s.t));
    if (!others.length) continue;
    const aligned=Math.abs(others[0].t-s.t)<=2000;
    const primary = others.find(x=>x.id===s.keeper) ?? (aligned?others[0]:atEnd[0]??others[0]);
    const linked = primary.id === s.keeper;
    const triple = linked && others.find(x=>x.src==="lastfm_export" && x.keeper===primary.id);
    const lf=triple || (primary.src==="lastfm_export" && primary);
    const competing=lf ? around(ends,lf.t).filter(x=>x!==s) : [];
    for(const x of competing) nearby.add(x);
    const group = linked ? triple ? "triple" : primary.src==="companion" ? "companion" : "lastfm"
      : atEnd.length && !aligned ? "endOnly" : Math.abs(primary.t-s.t)<=120000 ? "ambiguous" : "negative";
    const context=[...nearby].filter(x=>x!==primary && x!==triple)
      .sort((a,b)=>Number(competing.includes(b))-Number(competing.includes(a)) ||
        Math.abs(a.t-s.t)-Math.abs(b.t-s.t)).slice(0,4);
    const item = { id:s.id, rec:s.rec, linked, group, strata:[], video:videoKeys.has(s.key),
      plays:[s,primary,...(triple?[triple]:[]),...context].map(x=>({
        source:x.src, basis:x.src==="spotify_extended"?"estimated_start":x.src==="lastfm_export"?"scrobble":"device_start",
        time:new Date(x.t).toISOString(), end:x.end==null?null:new Date(x.end).toISOString(),
        ms:x.ms, offline:x.offline, skipped:x.skipped, reasonEnd:x.reasonEnd, deviceFlags:x.flags,
        deltaStartMs:x.t-s.t, deltaEndMs:s.end==null?null:x.t-s.end
      })) };
    offer(group,item);
    if (aligned) offer("startAligned",item);
    if (aligned && (atEnd.length || competing.length)) offer("competingAnchors",item);
    if ([...nearby].some(x=>x.src===s.src) || others.length > new Set(others.map(x=>x.src)).size) offer("repeat",item);
    if (s.offline) offer("offline",item);
    if (s.skipped || s.ms<30000 || s.reasonEnd!==1) offer("partial",item);
    if (item.video) offer("video",item);
  }
  // Count every membership, even when another pool selected this case.
  const unique = new Map(Object.values(pools).flat().map(x=>[x.rec+":"+x.id,x]));
  return {counts,cases:[...unique.values()]};
}

export function calibration(sql, owner, videoKeys) {
  const data = sql(`select json_build_array(st.recording_id::text,x.id::text,x.source_kind,
    floor(extract(epoch from x.t_sort)*1000),x.ms_played,x.offline,x.skipped,
    e.listen_id::text,case when x.source_kind='spotify_extended' then encode(x.record_key,'hex') end,
    floor(extract(epoch from case when x.ts_basis='end' then x.ts_raw else co.ts_end end)*1000),
    x.reason_end,co.flags)
    from lde.owner_state os join lde.builds b on b.id=os.active_build_id and b.owner_id=os.owner_id
    join lde.observations x on x.owner_id=os.owner_id and x.batch_id=any(b.batch_ids)
    join lde.source_tracks st on st.id=x.source_track_id and st.owner_id=os.owner_id
    left join lde.companion_observations co on co.observation_id=x.id and co.owner_id=x.owner_id
    left join lde.listen_evidence e on e.build_id=b.id and e.observation_id=x.id and e.role=2
    where os.owner_id=${owner} and x.content='music' and x.private_session is not true
      and st.recording_id is not null and x.start_est is not null
      and not exists(select from lde.decisions d where d.owner_id=os.owner_id and d.revoked_at is null
        and d.kind='exclude_observation' and (d.payload->>'observation_id')::bigint=x.id)
    order by st.recording_id,x.t_sort,x.id`);
  const rows = data ? data.split("\n").map(line=>{
    const [rec,id,src,t,ms,offline,skipped,keeper,key,end,reasonEnd,flags]=JSON.parse(line);
    return {rec,id,src,t,ms,offline,skipped,keeper,key,end,reasonEnd,flags};
  }) : [];
  const result=sampleCases(rows,videoKeys);
  if (result.cases.length) {
    const names=JSON.parse(sql(`select json_object_agg(r.id,json_build_array(a.display_name,r.title))
      from lde.recordings r join lde.artists a on a.id=r.artist_id and a.owner_id=r.owner_id
      where r.owner_id=${owner} and r.id=any(array[${result.cases.map(x=>x.rec).join(",")}]::bigint[])`));
    for (const item of result.cases) {
      item.track=names[item.rec];
      delete item.id; delete item.rec;
    }
  }
  return result;
}

export function score(cases) {
  const scores = {unique:{correct:0,falseMerge:0,missed:0,uncertain:0},uniqueReviewed:cases.length, memberships:0, overlappingCases:0, anchors:{}};
  for (const item of cases) {
    scores.memberships+=item.strata.length;
    if(item.strata.length>1) scores.overlappingCases++;
  }
  for (const item of cases) for (const key of ["unique",...item.strata]) {
    const s = scores[key] ??= {correct:0,falseMerge:0,missed:0,uncertain:0};
    if (!["y","n"].includes(item.label)) s.uncertain++;
    else if (item.linked === (item.label==="y")) s.correct++;
    else if (item.linked) s.falseMerge++;
    else s.missed++;
  }
  // Mutually exclusive primary hypotheses avoid summing overlapping samples.
  for (const item of cases) {
    const k=item.strata.includes("competingAnchors")?"competing":item.strata.includes("startAligned")?"start":
      item.group==="endOnly"?"end":"neither";
    scores.anchors[k]=(scores.anchors[k]??0)+1;
  }
  return scores;
}

export async function review(cases) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("terminal required");
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try {
    for (const item of cases) {
      console.log(JSON.stringify({track:item.track,videoContainer:item.video,plays:item.plays}));
      item.label=(await rl.question(item.group==="triple" ? "Are the first THREE rows one play? [y/n/?] " : "Are the first two rows the same play? [y/n/?] ")).trim().toLowerCase();
    }
    return score(cases);
  } finally { rl.close(); }
}
