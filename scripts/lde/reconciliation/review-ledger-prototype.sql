-- LDE.3c B2b: experimental private persistence, for isolated DB tests ONLY.
-- NOT a deployment migration. No public RPC, scheduler or canonical consumer.
begin;
create table lde.matcher_review_events (
  seq bigint generated always as identity primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  snapshot_hash text not null check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  build_id bigint not null,
  build_hash text not null check (build_hash ~ '^[0-9a-f]{64}$'),
  version text not null check (version = 'm1-reference-v2'),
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
-- Trusted local caller must validate the exact snapshot and candidate in JS
-- before appending. The database enforces scope, current build, pair ownership,
-- revision, unique active pairing and undo integrity independently.
create function lde._matcher_review_append(
  p_owner uuid,p_snapshot text,p_build bigint,p_build_hash text,p_version text,
  p_revision bigint,p_event text,p_action text,p_companion bigint,p_lastfm bigint,p_approval text
) returns jsonb language plpgsql security invoker
set search_path = pg_catalog, pg_temp as $$
declare cur lde.matcher_review_events%rowtype;
        rev bigint;
        new_seq bigint;
        active_id bigint;
begin
  if p_owner is null or p_snapshot is null or p_snapshot !~ '^[0-9a-f]{64}$'
     or p_build_hash is null or p_build_hash !~ '^[0-9a-f]{64}$'
     or p_version is distinct from 'm1-reference-v2'
     or p_revision is null or p_revision<0
     or p_event is null or p_event !~ '^[A-Za-z0-9._:-]{1,128}$'
     or p_action is null or p_action not in ('approve','revoke') then
    raise exception 'lde_matcher_bad_event';
  end if;
  -- Serializes writers for this owner. No change to owner_state itself.
  select active_build_id into active_id from lde.owner_state
    where owner_id=p_owner and not needs_rebuild for update;
  if not found or active_id is distinct from p_build or not exists(
    select 1 from lde.builds b where b.id=active_id and b.owner_id=p_owner
    and b.status='active' and b.matcher_version='m0' and b.qualifier_version='q1'
    and encode(b.input_fingerprint,'hex')=p_build_hash
    and b.input_fingerprint=lde._fingerprint(p_owner,'m0','q1')
  ) then raise exception 'lde_matcher_stale_build'; end if;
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
  if p_action='approve' then
    if p_approval is not null or p_companion is null or p_lastfm is null or not exists(
      select 1 from lde.observations c join lde.observations l on l.id=p_lastfm
      join lde.import_batches cb on cb.id=c.batch_id and cb.owner_id=p_owner and cb.status='committed'
      join lde.import_batches lb on lb.id=l.batch_id and lb.owner_id=p_owner and lb.status='committed'
      where c.id=p_companion and c.owner_id=p_owner and l.owner_id=p_owner
      and c.source_kind='companion' and l.source_kind='lastfm_export'
      and c.content='music' and l.content='music'
    ) then raise exception 'lde_matcher_invalid_pair'; end if;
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
