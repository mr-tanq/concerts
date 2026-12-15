// Local only. Assignments come from the staged engine's actual evidence.
// Sampling never creates decisions or changes the matching window.
import { randomInt } from "node:crypto";
import { createInterface } from "node:readline/promises";

export const strata = ["lastfm","companion","triple","ambiguous","repeat","offline","video","negative"];
export function sampleCases(rows, videoKeys, limit = 12) {
  const pools = Object.fromEntries(strata.map(k => [k, []]));
  const counts = Object.fromEntries(strata.map(k => [k, 0]));
  function offer(k, item) {
    const n = ++counts[k];
    const j = n <= limit ? n-1 : randomInt(n);
    if (j < limit) pools[k][j] = item;
  }
  // Rows sorted by strict recording and start. Include close negatives
  // outside the matcher search without making them eligible for linking.
  for (let i=0; i<rows.length; i++) {
    const s = rows[i];
    if (s.src !== "spotify_extended") continue;
    const nearby = [];
    for (const step of [-1,1]) {
      for (let j=i+step; rows[j]?.rec === s.rec && Math.abs(rows[j].t-s.t)<=600000; j+=step)
        nearby.push(rows[j]);
    }
    const others = nearby.filter(x=>x.src==="companion" || x.src==="lastfm_export")
      .sort((a,b)=>Math.abs(a.t-s.t)-Math.abs(b.t-s.t));
    if (!others.length) continue;
    const primary = others.find(x=>x.id===s.keeper) ?? others[0];
    const linked = primary.id === s.keeper;
    const triple = linked && others.find(x=>x.src==="lastfm_export" && x.keeper===primary.id);
    const group = linked ? triple ? "triple" : primary.src==="companion" ? "companion" : "lastfm"
      : Math.abs(primary.t-s.t)<=120000 ? "ambiguous" : "negative";
    const context=nearby.filter(x=>x!==primary && x!==triple)
      .sort((a,b)=>Math.abs(a.t-s.t)-Math.abs(b.t-s.t)).slice(0,4);
    const item = { id:s.id, rec:s.rec, linked, group, offline:s.offline, video:videoKeys.has(s.key),
      plays:[s,primary,...(triple?[triple]:[]),...context]
        .map(x=>({source:x.src, start:new Date(x.t).toISOString(), ms:x.ms, offline:x.offline, skipped:x.skipped})) };
    offer(group,item);
    if (nearby.some(x=>x.src===s.src) || others.length > new Set(others.map(x=>x.src)).size) offer("repeat",item);
    if (s.offline) offer("offline",item);
    if (item.video) offer("video",item);
  }
  const unique = new Map();
  for (const [k,pool] of Object.entries(pools)) for (const item of pool) {
    if (!unique.has(item.id)) unique.set(item.id,{...item,strata:[]});
    unique.get(item.id).strata.push(k);
  }
  return {counts,cases:[...unique.values()]};
}

export function calibration(sql, owner, videoKeys) {
  const data = sql(`select json_build_array(st.recording_id::text,x.id::text,x.source_kind,
    floor(extract(epoch from x.t_sort)*1000),x.ms_played,x.offline,x.skipped,
    e.listen_id::text,case when x.source_kind='spotify_extended' then encode(x.record_key,'hex') end)
    from lde.owner_state os join lde.builds b on b.id=os.active_build_id and b.owner_id=os.owner_id
    join lde.observations x on x.owner_id=os.owner_id and x.batch_id=any(b.batch_ids)
    join lde.source_tracks st on st.id=x.source_track_id and st.owner_id=os.owner_id
    left join lde.listen_evidence e on e.build_id=b.id and e.observation_id=x.id and e.role=2
    where os.owner_id=${owner} and x.content='music' and x.private_session is not true
      and st.recording_id is not null and x.start_est is not null
      and not exists(select from lde.decisions d where d.owner_id=os.owner_id and d.revoked_at is null
        and d.kind='exclude_observation' and (d.payload->>'observation_id')::bigint=x.id)
    order by st.recording_id,x.t_sort,x.id`);
  const rows = data ? data.split("\n").map(line=>{
    const [rec,id,src,t,ms,offline,skipped,keeper,key]=JSON.parse(line);
    return {rec,id,src,t,ms,offline,skipped,keeper,key};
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
  const scores = {};
  for (const item of cases) for (const key of item.strata) {
    const s = scores[key] ??= {correct:0,falseMerge:0,missed:0,uncertain:0};
    if (!["y","n"].includes(item.label)) s.uncertain++;
    else if (item.linked === (item.label==="y")) s.correct++;
    else if (item.linked) s.falseMerge++;
    else s.missed++;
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
