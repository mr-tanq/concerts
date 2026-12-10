// LDE.3c phase A: read-only, strict-identity Last.fm/Companion calibration.
// No imports, mutations, API endpoints, network calls or automatic decisions.
// Real review output belongs on the owner's device, never in CI or GitHub.
export function calibrationSql(ownerId, { review = false } = {}) {
  if (typeof ownerId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId)) {
    throw new Error("Explicit owner UUID required");
  }
  const ctes = `with
  scope as (select '${ownerId}'::uuid as owner_id),
  bounds as (
    select min(o.t_sort) as lo, max(o.t_sort) as hi
    from lde.observations o join scope s on s.owner_id=o.owner_id
    join lde.import_batches b on b.id=o.batch_id and b.status='committed'
    where o.source_kind='lastfm_export' and o.content='music'
  ),
  companions as materialized (
    select o.id,o.owner_id,o.start_est,st.recording_id,st.duration_ms,
           o.ms_played,st.artist_raw,st.track_raw,l.qualification::text as qualification
    from lde.observations o join scope s on s.owner_id=o.owner_id
    join lde.import_batches b on b.id=o.batch_id and b.status='committed'
    join lde.source_tracks st on st.id=o.source_track_id and st.owner_id=o.owner_id
    join bounds bo on o.t_sort between bo.lo and bo.hi
    left join lde.owner_state os on os.owner_id=o.owner_id
    left join lde.listens l on l.build_id=os.active_build_id and l.id=o.id
    where o.source_kind='companion' and o.content='music'
      and o.start_est is not null and st.recording_id is not null
      and o.skipped is not true and o.offline is not true and o.private_session is not true
      and not exists(select 1 from lde.decisions d where d.owner_id=o.owner_id
        and d.revoked_at is null and d.kind='exclude_observation'
        and d.payload->>'observation_id'=o.id::text)
  ),
  pairs as (
    select c.id as cid, x.id as lid, c.start_est as companion_start,
      x.start_est as lastfm_start,c.artist_raw as companion_artist,c.track_raw as companion_track,
      x.artist_raw as lastfm_artist,x.track_raw as lastfm_track,
      c.qualification,x.qualification as lastfm_qualification,c.ms_played,
      abs(extract(epoch from x.start_est-c.start_est)) as delta,
      least(120::numeric,coalesce(c.duration_ms/2000.0,75),coalesce(x.duration_ms/2000.0,75)) as duration_cap
    from companions c join lateral (
      select o.id,o.start_est,st.duration_ms,st.artist_raw,st.track_raw,l.qualification::text as qualification
      from lde.observations o
      join lde.import_batches b on b.id=o.batch_id and b.status='committed'
      join lde.source_tracks st on st.id=o.source_track_id and st.owner_id=o.owner_id
      left join lde.owner_state os on os.owner_id=o.owner_id
      left join lde.listens l on l.build_id=os.active_build_id and l.id=o.id
      where o.owner_id=c.owner_id and o.source_kind='lastfm_export' and o.content='music'
        and o.t_sort between c.start_est-interval '120 seconds' and c.start_est+interval '120 seconds'
        and o.start_est is not null and st.recording_id=c.recording_id
        and o.skipped is not true and o.offline is not true and o.private_session is not true
        and not exists(select 1 from lde.decisions d where d.owner_id=o.owner_id
          and d.revoked_at is null and d.kind='exclude_observation'
          and d.payload->>'observation_id'=o.id::text)
    ) x on true
  ),
  degrees as (
    select *, count(*) over(partition by cid) as companion_candidates,
      count(*) over(partition by lid) as lastfm_candidates
    from pairs
  ),
  classified as (
    select *, case
      when companion_candidates<>1 or lastfm_candidates<>1 then 'ambiguous'
      when delta>least(2,duration_cap) then 'outside_proposal_window'
      when qualification is distinct from 'qualified' or lastfm_qualification is distinct from 'source_asserted'
        then 'qualification_review'
      else 'proposed_pair' end as category
    from degrees
  ),
  review_rows as (
    select category,cid,lid,companion_start,lastfm_start,companion_artist,companion_track,
      lastfm_artist,lastfm_track,qualification,lastfm_qualification,ms_played,delta
    from classified
    union all
    select 'no_strict_candidate',c.id,null,c.start_est,null,c.artist_raw,c.track_raw,
      null,null,c.qualification,null,c.ms_played,null
    from companions c where not exists(select 1 from pairs p where p.cid=c.id)
  )`;
  if (review) {
    // Deterministic pseudo-random samples, up to 50 proposed and 50 other
    // cases. These are review candidates, never recorded decisions.
    return ctes + `, ranked as (
      select *, row_number() over(partition by (category='proposed_pair')
        order by md5(cid::text||':'||coalesce(lid::text,'-')),cid,lid) as rn
      from review_rows
    ) select coalesce(jsonb_agg(to_jsonb(r)-'rn' order by category,rn),'[]'::jsonb)
      from ranked r where rn<=50;`;
  }
  return ctes + `
    select jsonb_build_object(
      'eligible_companion_in_overlap',(select count(*) from companions),
      'candidate_pairs',count(*),
      'companion_with_candidate',count(distinct cid),
      'lastfm_with_candidate',count(distinct lid),
      'within_2s',count(*) filter(where delta<=2),
      'within_2_10s',count(*) filter(where delta>2 and delta<=10),
      'within_10_30s',count(*) filter(where delta>10 and delta<=30),
      'within_30_75s',count(*) filter(where delta>30 and delta<=75),
      'within_75_120s',count(*) filter(where delta>75),
      'proposed_pairs',count(*) filter(where category='proposed_pair'),
      'ambiguous_pairs',count(*) filter(where category='ambiguous'),
      'qualification_review_pairs',count(*) filter(where category='qualification_review'),
      'outside_proposal_window',count(*) filter(where category='outside_proposal_window'),
      'companion_without_candidate',(select count(*) from review_rows where category='no_strict_candidate'),
      'min_delta_seconds',round(min(delta),3),
      'max_delta_seconds',round(max(delta),3)
    ) from classified;`;
}
