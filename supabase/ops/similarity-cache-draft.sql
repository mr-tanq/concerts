-- S3 deployment candidate: tested in isolated PostgreSQL. Apply only after owner approval.
-- One successful response per owner/seed/provider. An empty successful
-- response is meaningful; a provider failure is not stored as empty.
begin;
create table lde.similarity_cache (
  owner_id uuid not null references lde.owner_state(owner_id) on delete cascade,
  seed_key text not null check (length(seed_key) between 1 and 300),
  seed_display text not null check (length(seed_display) between 1 and 300),
  source text not null check (source in ('deezer','listenbrainz')),
  seed_source_id text not null check (length(seed_source_id) between 1 and 100),
  fetched_at timestamptz not null,
  edges jsonb not null check (case when jsonb_typeof(edges)='array' then jsonb_array_length(edges)<=100 else false end),
  primary key (owner_id,seed_key,source)
);
alter table lde.similarity_cache enable row level security;
create policy similarity_cache_owner on lde.similarity_cache
 for all to authenticated
 using (owner_id=(select auth.uid())) with check (owner_id=(select auth.uid()));
revoke all on table lde.similarity_cache from public, anon, authenticated, service_role;
-- The single browser endpoint is read-only and bound to auth.uid().
-- Match the existing Vault boundary: fixed search path, no owner argument,
-- no private schema usage or table grants, no anonymous/service access.
create function public.lde_similarity_cache() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $
declare o uuid := lde._owner();
begin
  return jsonb_build_object('private', true, 'entries', coalesce((
    select jsonb_agg(jsonb_build_object('seed',seed_display,'seedId',seed_source_id,
      'source',source,'state','ok','fetchedAt',fetched_at,'edges',edges)
      order by seed_key,source)
    from lde.similarity_cache where owner_id=o
      and fetched_at > now()-interval '30 days' and fetched_at <= now()
  ),'[]'::jsonb));
end $;
revoke all on function public.lde_similarity_cache() from public, anon, authenticated, service_role;
grant execute on function public.lde_similarity_cache() to authenticated;
commit;
