-- S2 REVIEW ONLY. Not a migration; do not apply to production before review.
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
-- No API schema grant, RPC, service credential, or browser access introduced.
commit;
