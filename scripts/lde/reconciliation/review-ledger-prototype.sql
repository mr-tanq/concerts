-- LDE.3c B2b: experimental private persistence, for isolated DB tests ONLY.
-- NOT a deployment migration. No public RPC, scheduler or canonical consumer.
begin;
create table lde.matcher_review_events (
  seq bigint generated always as identity primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  snapshot_hash text not null check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  build_id bigint not null,
  build_hash text not null check (build_hash ~ '^[0-9a-f]{64}$'),
  version text not null check (version = 'm1-reference-v3'),
  event_id text not null check (event_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  action text not null check (action in ('approve','revoke')),
  companion_id bigint not null references lde.observations(id) on delete cascade,
  lastfm_id bigint not null references lde.observations(id) on delete cascade,
  approval_id text,
  created_at timestamptz not null default now(),
  unique(owner_id,snapshot_hash,event_id),
  foreign key(owner_id,snapshot_hash,approval_id)
    references lde.matcher_review_events(owner_id,snapshot_hash,event_id) on delete cascade,
  check (companion_id<>lastfm_id),
  check ((action='approve' and approval_id is null) or
         (action='revoke' and approval_id is not null))
);
create index matcher_review_owner_sequence on lde.matcher_review_events(owner_id,snapshot_hash,seq);
create index matcher_review_companion on lde.matcher_review_events(companion_id);
create index matcher_review_lastfm on lde.matcher_review_events(lastfm_id);
create unique index matcher_review_once_revoked
  on lde.matcher_review_events(owner_id,snapshot_hash,approval_id) where action='revoke';
alter table lde.matcher_review_events enable row level security;
create policy matcher_review_owner on lde.matcher_review_events for all to authenticated
  using ((select auth.uid())=owner_id) with check ((select auth.uid())=owner_id);
revoke all on lde.matcher_review_events from public, anon, authenticated, service_role;
revoke all on sequence lde.matcher_review_events_seq_seq from public, anon, authenticated, service_role;

-- SECURITY INVOKER, private schema, deliberately no API grants.
-- Trusted local caller only. Server independently verifies the snapshot hash,
-- candidate eligibility, owner/source scope, revision and undo integrity.
-- Recompute the same bounded snapshot inside PostgreSQL. All values in
-- the digest arrays are enums, numeric values, booleans, null or numeric/UUID
-- IDs, so compacting JSON whitespace cannot alter string content.
create function lde._matcher_review_snapshot(p_owner uuid) returns jsonb
language sql stable security invoker set search_path = pg_catalog, pg_temp as $$
with active as (
    select b.id,b.input_fingerprint,b.owner_id
    from lde.owner_state os join lde.builds b
      on b.id=os.active_build_id and b.owner_id=os.owner_id
    where os.owner_id=p_owner and not os.needs_rebuild
      and b.status='active' and b.matcher_version='m0' and b.qualifier_version='q1'
      and b.input_fingerprint=lde._fingerprint(os.owner_id,'m0','q1')
  ), selected as materialized (
    select o.id::text as id,o.owner_id::text as "ownerId",
      o.source_kind::text as source,o.content::text as content,
      r.id::text as "recordingId",
      extract(epoch from o.start_est)*1000 as "startMs",
      st.duration_ms as "durationMs",true as committed,
      o.skipped,o.offline,o.private_session as "privateSession",
      (l.id is null or (l.flags & 34)<>0 or exists(
        select 1 from lde.decisions d where d.owner_id=o.owner_id
        and d.revoked_at is null and d.kind='exclude_observation'
        and d.payload->>'observation_id'=o.id::text)) as excluded,
      (l.id is null or (l.flags & 1)<>0) as "duplicateSuspect",
      case when l.recording_id=r.id then l.qualification::text end as qualification
    from active a join lde.observations o on o.owner_id=a.owner_id
    join lde.import_batches b on b.id=o.batch_id and b.owner_id=o.owner_id
      and b.source_kind=o.source_kind and b.status='committed'
    left join lde.source_tracks st on st.id=o.source_track_id and st.owner_id=o.owner_id
      and st.source_kind=o.source_kind
    left join lde.recordings r on r.id=st.recording_id and r.owner_id=o.owner_id
    left join lde.listens l on l.build_id=a.id and l.id=o.id
    where o.content='music'
    order by o.id limit 400001
  )
  select jsonb_build_object('ownerId',p_owner::text,
    'buildId',(select id::text from active),
    'buildFingerprint',(select encode(input_fingerprint,'hex') from active),
    'rows',coalesce((select jsonb_agg(to_jsonb(s) order by s.id) from selected s),'[]'::jsonb));
$$;
create function lde._matcher_review_hash(s jsonb) returns text
language sql immutable security invoker set search_path = pg_catalog, pg_temp as $$
  select case when s->>'buildId' is null or jsonb_array_length(s->'rows')>400000
    or exists(select 1 from jsonb_array_elements(s->'rows') r
      where (r->>'startMs')::numeric <> trunc((r->>'startMs')::numeric))
    then null else encode(sha256(convert_to(replace(jsonb_build_array(
      'm1-reference-v3',s->'ownerId',s->'buildId',s->'buildFingerprint',
      coalesce((select jsonb_agg(jsonb_build_array(
        r->'id',r->'ownerId',r->'source',r->'content',r->'recordingId',
        trim_scale((r->>'startMs')::numeric),r->'durationMs',r->'committed',
        r->'skipped',r->'offline',r->'privateSession',r->'excluded',
        r->'duplicateSuspect',r->'qualification') order by (r->>'id') collate "C")
        from jsonb_array_elements(s->'rows') r),'[]'::jsonb)
    )::text,' ',''),'UTF8')),'hex') end
$$;
create function lde._matcher_review_candidate(s jsonb,p_c bigint,p_l bigint) returns boolean
language sql immutable security invoker set search_path = pg_catalog, pg_temp as $$
  with comparable as materialized (
    select * from jsonb_to_recordset(s->'rows') as r(
      id text,source text,"recordingId" text,"startMs" numeric,"durationMs" integer,
      skipped boolean,offline boolean,"privateSession" boolean,excluded boolean,
      "duplicateSuspect" boolean,qualification text)
    where source in ('companion','lastfm_export')
      and "recordingId" is not null and "startMs" is not null
  ), pair as (
    select c.id as cid,l.id as lid
    from comparable c join comparable l on l."recordingId"=c."recordingId"
    where c.id=p_c::text and c.source='companion' and l.id=p_l::text and l.source='lastfm_export'
      and c.skipped is not true and c.offline is not true and c."privateSession" is not true
      and l.skipped is not true and l.offline is not true and l."privateSession" is not true
      and not c.excluded and not l.excluded and not c."duplicateSuspect" and not l."duplicateSuspect"
      and c.qualification='qualified' and l.qualification='source_asserted'
      and abs(c."startMs"-l."startMs")<=least(2000,coalesce(c."durationMs"/2.0,75000),coalesce(l."durationMs"/2.0,75000))
      and (select count(*) from comparable x where x.source='lastfm_export'
        and x."recordingId"=c."recordingId" and abs(x."startMs"-c."startMs")<=120000)=1
      and (select count(*) from comparable x where x.source='companion'
        and x."recordingId"=l."recordingId" and abs(x."startMs"-l."startMs")<=120000)=1
  ) select exists(select 1 from pair)
$$;
revoke all on function lde._matcher_review_snapshot(uuid),
  lde._matcher_review_hash(jsonb),lde._matcher_review_candidate(jsonb,bigint,bigint)
  from public,anon,authenticated,service_role;

create function lde._matcher_review_append(
  p_owner uuid,p_snapshot text,p_build bigint,p_build_hash text,p_version text,
  p_revision bigint,p_event text,p_action text,p_companion bigint,p_lastfm bigint,p_approval text
) returns jsonb language plpgsql security invoker
set search_path = pg_catalog, pg_temp as $$
declare cur lde.matcher_review_events%rowtype;
        rev bigint;
        new_seq bigint;
        active_id bigint;
        snapshot jsonb;
begin
  if p_owner is null or p_snapshot is null or p_snapshot !~ '^[0-9a-f]{64}$'
     or p_build_hash is null or p_build_hash !~ '^[0-9a-f]{64}$'
     or p_version is distinct from 'm1-reference-v3'
     or p_revision is null or p_revision<0
     or p_event is null or p_event !~ '^[A-Za-z0-9._:-]{1,128}$'
     or p_action is null or p_action not in ('approve','revoke') then
    raise exception 'lde_matcher_bad_event';
  end if;
  -- Use the Vault's existing owner advisory lock before taking the row lock.
  perform lde._lock(p_owner);
  -- Serializes writers for this owner. No change to owner_state itself.
  select active_build_id into active_id from lde.owner_state
    where owner_id=p_owner and not needs_rebuild for update;
  if not found or active_id is distinct from p_build or not exists(
    select 1 from lde.builds b where b.id=active_id and b.owner_id=p_owner
    and b.status='active' and b.matcher_version='m0' and b.qualifier_version='q1'
    and encode(b.input_fingerprint,'hex')=p_build_hash
    and b.input_fingerprint=lde._fingerprint(p_owner,'m0','q1')
  ) then raise exception 'lde_matcher_stale_build'; end if;
  snapshot:=lde._matcher_review_snapshot(p_owner);
  if lde._matcher_review_hash(snapshot) is distinct from p_snapshot then
    raise exception 'lde_matcher_stale_ledger'; end if;
  if exists(select 1 from lde.matcher_review_events e where e.owner_id=p_owner
    and e.snapshot_hash=p_snapshot and (e.build_id<>p_build or e.build_hash<>p_build_hash
      or e.version<>p_version)) then raise exception 'lde_matcher_stale_ledger'; end if;
  select coalesce(max(seq),0) into rev from lde.matcher_review_events
    where owner_id=p_owner and snapshot_hash=p_snapshot;
  if rev<>p_revision then raise exception 'lde_matcher_revision_conflict'; end if;
  if exists(select 1 from lde.matcher_review_events where owner_id=p_owner
    and snapshot_hash=p_snapshot and event_id=p_event) then
    raise exception 'lde_matcher_duplicate_event';
  end if;
  -- New approvals consume storage; reuse the Vault's stop/critical gate.
  -- Revocations remain possible under pressure (small append-only event).
  if p_action='approve' then
    perform lde._require_capacity();
    if p_approval is not null or p_companion is null or p_lastfm is null or not exists(
      select 1 from lde.observations c join lde.observations l on l.id=p_lastfm
      join lde.import_batches cb on cb.id=c.batch_id and cb.owner_id=p_owner and cb.status='committed'
      join lde.import_batches lb on lb.id=l.batch_id and lb.owner_id=p_owner and lb.status='committed'
      where c.id=p_companion and c.owner_id=p_owner and l.owner_id=p_owner
      and c.source_kind='companion' and l.source_kind='lastfm_export'
      and c.content='music' and l.content='music'
    ) then raise exception 'lde_matcher_invalid_pair'; end if;
    if not lde._matcher_review_candidate(snapshot,p_companion,p_lastfm) then
      raise exception 'lde_matcher_invalid_candidate'; end if;
    if exists(select 1 from lde.matcher_review_events a
      where a.owner_id=p_owner and a.snapshot_hash=p_snapshot and a.action='approve'
      and (a.companion_id=p_companion or a.lastfm_id=p_lastfm)
      and not exists(select 1 from lde.matcher_review_events r where r.owner_id=a.owner_id
        and r.snapshot_hash=a.snapshot_hash and r.approval_id=a.event_id and r.action='revoke'))
    then raise exception 'lde_matcher_pair_occupied'; end if;
  else
    select * into cur from lde.matcher_review_events a where a.owner_id=p_owner
      and a.snapshot_hash=p_snapshot and a.event_id=p_approval and a.action='approve';
    if not found or p_companion is not null or p_lastfm is not null or exists(
      select 1 from lde.matcher_review_events r where r.owner_id=p_owner
      and r.snapshot_hash=p_snapshot and r.approval_id=p_approval and r.action='revoke')
    then raise exception 'lde_matcher_invalid_revocation'; end if;
    p_companion:=cur.companion_id; p_lastfm:=cur.lastfm_id;
  end if;
  insert into lde.matcher_review_events(owner_id,snapshot_hash,build_id,build_hash,version,
    event_id,action,companion_id,lastfm_id,approval_id)
  values(p_owner,p_snapshot,p_build,p_build_hash,p_version,p_event,p_action,p_companion,p_lastfm,p_approval)
  returning seq into new_seq;
  return jsonb_build_object('revision',new_seq::text);
end $$;
revoke all on function lde._matcher_review_append(uuid,text,bigint,text,text,bigint,text,text,bigint,bigint,text)
  from public,anon,authenticated,service_role;
commit;
