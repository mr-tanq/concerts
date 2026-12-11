-- LDE.3c consolidated canonical history rehearsal.
-- Private privileged compare-only functions; NOT a deployment migration.
-- Load after review-ledger-prototype.sql in a throwaway test database.
begin;

create table lde.identity_review_events (
  seq bigint generated always as identity primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_id text not null check (event_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  action text not null check (action in ('approve','revoke')),
  from_recording bigint not null references lde.recordings(id) on delete cascade,
  to_recording bigint not null references lde.recordings(id) on delete cascade,
  evidence_hash text not null check (evidence_hash ~ '^[0-9a-f]{64}$'),
  approval_id text,
  created_at timestamptz not null default now(),
  unique(owner_id,event_id),
  foreign key(owner_id,approval_id) references lde.identity_review_events(owner_id,event_id) on delete cascade,
  check (from_recording<>to_recording),
  check ((action='approve' and approval_id is null) or (action='revoke' and approval_id is not null))
);
create index identity_review_owner_seq on lde.identity_review_events(owner_id,seq);
create index identity_review_from on lde.identity_review_events(from_recording);
create index identity_review_to on lde.identity_review_events(to_recording);
create unique index identity_review_once_revoked on lde.identity_review_events(owner_id,approval_id) where action='revoke';
alter table lde.identity_review_events enable row level security;
create policy identity_review_owner on lde.identity_review_events for all to authenticated
  using ((select auth.uid())=owner_id) with check ((select auth.uid())=owner_id);
revoke all on lde.identity_review_events from public,anon,authenticated,service_role;
revoke all on sequence lde.identity_review_events_seq_seq from public,anon,authenticated,service_role;

-- Evidence binds exact identities and the committed source-track set, not
-- the number of plays. A repeat of the same source track does not invalidate
-- a decision; a new track identity or provider conflict does. Names/URIs are
-- hashed inside the database and never copied into the ledger.
-- Deliberately limited to explicit recording mappings, not global aliases.
create function lde._identity_review_hash(p_owner uuid,p_from bigint,p_to bigint) returns text
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  with evidence as materialized (
    select r.id,r.norm_key,a.norm_key as artist_key,st.id as track_id,
      st.source_kind,st.provider_uri,
      lower(substring(st.provider_uri from '(?:^mbid:|;)track=([0-9a-fA-F-]{36})(?:;|$)')) as track_mbid,
      lower(substring(st.provider_uri from '(?:^mbid:|;)artist=([0-9a-fA-F-]{36})(?:;|$)')) as artist_mbid
    from lde.recordings r join lde.artists a on a.id=r.artist_id and a.owner_id=r.owner_id
    join lde.source_tracks st on st.recording_id=r.id and st.owner_id=r.owner_id
    where r.owner_id=p_owner and r.id in (p_from,p_to)
      and exists(select 1 from lde.observations o join lde.import_batches b
        on b.id=o.batch_id and b.owner_id=o.owner_id and b.source_kind=o.source_kind
        where o.owner_id=p_owner and o.source_track_id=st.id and o.source_kind=st.source_kind
          and o.content='music' and b.status='committed')
    order by r.id,st.id limit 10001
  )
  select case when p_from=p_to or count(*)>10000 or count(distinct id)<>2
      or count(distinct norm_key)<>1 or count(distinct track_mbid)>1
      or count(distinct artist_mbid)>1
    then null else encode(sha256(convert_to(jsonb_build_array(
      'identity-review-v1',p_owner::text,p_from::text,p_to::text,
      jsonb_agg(jsonb_build_array(id::text,norm_key,artist_key,track_id::text,source_kind,provider_uri)
        order by id,track_id))::text,'UTF8')),'hex') end
  from evidence
$$;

create function lde._identity_review_active(p_owner uuid)
returns setof lde.identity_review_events
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  select a.* from lde.identity_review_events a
  where a.owner_id=p_owner and a.action='approve'
    and not exists(select 1 from lde.identity_review_events r
      where r.owner_id=a.owner_id and r.action='revoke' and r.approval_id=a.event_id)
$$;

-- Private privileged caller must present an explicit, reviewed direction
-- (from -> retained recording). No UI/API grants or automatic approval.
create function lde._identity_review_append(
  p_owner uuid,p_revision bigint,p_event text,p_action text,
  p_from bigint,p_to bigint,p_hash text,p_approval text,p_confirm text
) returns jsonb language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare rev bigint; new_seq bigint; actual_hash text;
        old lde.identity_review_events%rowtype;
begin
  if p_owner is null or p_revision is null or p_revision<0
    or p_event is null or p_event !~ '^[A-Za-z0-9._:-]{1,128}$'
    or p_action is null or p_action not in ('approve','revoke')
    or p_confirm is distinct from 'REVIEW RECORDING IDENTITY'
  then raise exception 'lde_identity_bad_event'; end if;
  perform lde._lock(p_owner);
  if not exists(select 1 from lde.owner_state where owner_id=p_owner)
    then raise exception 'lde_identity_owner_missing'; end if;
  select coalesce(max(seq),0) into rev from lde.identity_review_events where owner_id=p_owner;
  if rev<>p_revision then raise exception 'lde_identity_revision_conflict'; end if;
  if exists(select 1 from lde.identity_review_events where owner_id=p_owner and event_id=p_event)
    then raise exception 'lde_identity_duplicate_event'; end if;
  if p_action='approve' then
    perform lde._require_capacity();
    if p_approval is not null or p_from is null or p_to is null or p_hash is null
      or p_hash !~ '^[0-9a-f]{64}$' then raise exception 'lde_identity_invalid_pair'; end if;
    actual_hash:=lde._identity_review_hash(p_owner,p_from,p_to);
    if actual_hash is null or actual_hash is distinct from p_hash
      then raise exception 'lde_identity_stale_or_conflicting_evidence'; end if;
    -- No chains, cycles, fan-out or transitive merges in the first version.
    if exists(select 1 from lde._identity_review_active(p_owner) a
      where a.from_recording in (p_from,p_to) or a.to_recording in (p_from,p_to))
      then raise exception 'lde_identity_occupied'; end if;
    if (select count(*) from lde._identity_review_active(p_owner))>=1000
      then raise exception 'lde_identity_limit'; end if;
  else
    select * into old from lde._identity_review_active(p_owner) a where a.event_id=p_approval;
    if not found or p_from is not null or p_to is not null or p_hash is not null
      then raise exception 'lde_identity_invalid_revocation'; end if;
    p_from:=old.from_recording; p_to:=old.to_recording; p_hash:=old.evidence_hash;
  end if;
  insert into lde.identity_review_events(owner_id,event_id,action,from_recording,to_recording,evidence_hash,approval_id)
  values(p_owner,p_event,p_action,p_from,p_to,p_hash,p_approval) returning seq into new_seq;
  return jsonb_build_object('revision',new_seq::text);
end $$;

-- Actual canonical rows for comparison, derived from the existing current
-- m0 build. Existing qualification, private/excluded and duplicate flags
-- remain authoritative. No new matches are inferred from identity mappings.
-- Only explicitly approved, fingerprint-current Companion/Last.fm pairs
-- are consolidated. Spotify remains a singleton pending calibration.
-- This function cannot activate or change a build.
create function lde._canonical_review_rows(
  p_owner uuid,p_snapshot text,p_play_revision bigint,p_identity_revision bigint
) returns table(primary_id bigint,recording_id bigint,ts_start timestamptz,ts_end timestamptz,
  start_uncert_s integer,ms_played integer,qualification lde.qualification,
  source_mask smallint,flags smallint,evidence_ids bigint[])
language plpgsql stable security invoker set search_path=pg_catalog,pg_temp as $$
declare s jsonb; bid bigint; rev bigint; ir bigint;
begin
  if p_owner is null or p_snapshot is null or p_play_revision is null or p_identity_revision is null
    then raise exception 'lde_canonical_invalid_input'; end if;
  s:=lde._matcher_review_snapshot(p_owner);
  if lde._matcher_review_hash(s) is distinct from p_snapshot
    then raise exception 'lde_canonical_stale_snapshot'; end if;
  bid:=(s->>'buildId')::bigint;
  select coalesce(max(e.seq),0) into rev from lde.matcher_review_events e
    where e.owner_id=p_owner and e.snapshot_hash=p_snapshot;
  select coalesce(max(e.seq),0) into ir from lde.identity_review_events e where e.owner_id=p_owner;
  if rev<>p_play_revision or ir<>p_identity_revision
    then raise exception 'lde_canonical_revision_conflict'; end if;
  -- Stale identity approvals are visible and must be explicitly revoked or
  -- re-reviewed. Never silently remap with changed source evidence.
  if exists(select 1 from lde._identity_review_active(p_owner) a
    where lde._identity_review_hash(p_owner,a.from_recording,a.to_recording) is distinct from a.evidence_hash)
    then raise exception 'lde_canonical_stale_identity'; end if;
  if exists(select 1 from lde.matcher_review_events e
    where e.owner_id=p_owner and e.snapshot_hash=p_snapshot
      and (e.build_id<>bid or e.build_hash<>(s->>'buildFingerprint') or e.version<>'m1-reference-v3'))
    then raise exception 'lde_canonical_stale_ledger'; end if;

  -- Defensive conservation checks on persisted active approvals. The hash
  -- protects the input snapshot; these guards protect evidence membership.
  if exists(
    with pairs as (
      select a.companion_id,a.lastfm_id from lde.matcher_review_events a
      where a.owner_id=p_owner and a.snapshot_hash=p_snapshot and a.action='approve'
        and not exists(select 1 from lde.matcher_review_events r where r.owner_id=a.owner_id
          and r.snapshot_hash=a.snapshot_hash and r.action='revoke' and r.approval_id=a.event_id)
    )
    select 1 from pairs p
    left join lde.listens c on c.build_id=bid and c.id=p.companion_id
    left join lde.listens lf on lf.build_id=bid and lf.id=p.lastfm_id
    left join lde.observations co on co.id=c.id and co.owner_id=p_owner
    left join lde.observations lo on lo.id=lf.id and lo.owner_id=p_owner
    where c.id is null or lf.id is null or co.id is null or lo.id is null
      or co.source_kind<>'companion' or lo.source_kind<>'lastfm_export'
      or c.recording_id<>lf.recording_id or c.qualification<>'qualified'
      or lf.qualification<>'source_asserted' or (c.flags & 35)<>0 or (lf.flags & 35)<>0
      or lf.ms_played is not null
  ) then raise exception 'lde_canonical_invalid_evidence'; end if;
  if exists(
    select x.obs from (
      select unnest(array[a.companion_id,a.lastfm_id]) as obs
      from lde.matcher_review_events a where a.owner_id=p_owner
        and a.snapshot_hash=p_snapshot and a.action='approve'
        and not exists(select 1 from lde.matcher_review_events r where r.owner_id=a.owner_id
          and r.snapshot_hash=a.snapshot_hash and r.action='revoke' and r.approval_id=a.event_id)
    ) x group by x.obs having count(*)>1
  ) then raise exception 'lde_canonical_duplicate_evidence'; end if;

  return query
  with approved as materialized (
    select a.companion_id,a.lastfm_id from lde.matcher_review_events a
    where a.owner_id=p_owner and a.snapshot_hash=p_snapshot and a.action='approve'
      and not exists(select 1 from lde.matcher_review_events r where r.owner_id=a.owner_id
        and r.snapshot_hash=a.snapshot_hash and r.action='revoke' and r.approval_id=a.event_id)
  ), mappings as materialized (
    select a.from_recording,a.to_recording from lde._identity_review_active(p_owner) a
  )
  select l.id,coalesce(m.to_recording,l.recording_id),l.ts_start,l.ts_end,
    l.start_uncert_s,l.ms_played,l.qualification,
    (l.source_mask | coalesce(lf.source_mask,0))::smallint,l.flags,
    case when lf.id is null then array[l.id] else array[l.id,lf.id] end
  from lde.listens l
  join lde.observations o on o.id=l.id and o.owner_id=p_owner
  join lde.recordings rec on rec.id=l.recording_id and rec.owner_id=p_owner
  left join approved p on p.companion_id=l.id
  left join lde.listens lf on lf.build_id=bid and lf.id=p.lastfm_id
  left join mappings m on m.from_recording=l.recording_id
  where l.build_id=bid and not exists(select 1 from approved x where x.lastfm_id=l.id)
  order by l.id;
end $$;

-- Counts and digest only: no raw names, provider IDs or times in the report.
-- Include the stale play approvals explicitly; old snapshots are not applied.
create function lde._canonical_review_summary(
  p_owner uuid,p_snapshot text,p_play_revision bigint,p_identity_revision bigint
) returns jsonb language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  with rows as materialized (
    select * from lde._canonical_review_rows(p_owner,p_snapshot,p_play_revision,p_identity_revision)
  ), counts as (
    select count(*) as listens,coalesce(sum(cardinality(evidence_ids)),0) as evidence,
      count(*) filter(where cardinality(evidence_ids)>1) as reviewed_pairs,
      count(*) filter(where qualification in ('qualified','source_asserted') and flags & 34=0) as plays,
      count(*) filter(where qualification='indeterminate' and flags & 34=0) as indeterminate,
      count(*) filter(where qualification='not_qualified' and flags & 34=0) as not_qualified,
      count(*) filter(where flags & 34<>0) as excluded,
      coalesce(sum(ms_played) filter(where flags & 34=0),0) as measured_ms,
      count(distinct recording_id) as recordings,
      encode(sha256(convert_to(coalesce(string_agg(jsonb_build_array(primary_id::text,recording_id::text,
        extract(epoch from ts_start),extract(epoch from ts_end),start_uncert_s,ms_played,
        qualification,source_mask,flags,evidence_ids)::text,E'\n' order by primary_id),''),'UTF8')),'hex') as digest
    from rows
  )
  select to_jsonb(counts)||jsonb_build_object('mode','compare-only','activation',false,
    'stale_play_approvals',(select count(*) from lde.matcher_review_events a
      where a.owner_id=p_owner and a.snapshot_hash<>p_snapshot and a.action='approve'
        and not exists(select 1 from lde.matcher_review_events r where r.owner_id=a.owner_id
          and r.snapshot_hash=a.snapshot_hash and r.action='revoke' and r.approval_id=a.event_id)))
  from counts
$$;

revoke all on function lde._identity_review_hash(uuid,bigint,bigint),lde._identity_review_active(uuid),
  lde._identity_review_append(uuid,bigint,text,text,bigint,bigint,text,text,text),
  lde._canonical_review_rows(uuid,text,bigint,bigint),lde._canonical_review_summary(uuid,text,bigint,bigint)
  from public,anon,authenticated,service_role;
commit;
