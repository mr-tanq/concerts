-- S3: reviewed deployment SQL. Apply only after explicit owner approval.
-- Private schema remains inaccessible to API roles. No scheduler or external I/O.
begin;
create table lde.similarity_cache (
  owner_id uuid not null references lde.owner_state(owner_id) on delete cascade,
  artist_id bigint not null references lde.artists(id) on delete cascade,
  source text not null check(source in ('deezer','listenbrainz')),
  seed_source_id text not null check(length(seed_source_id) between 1 and 100),
  fetched_at timestamptz not null default now(),
  edges jsonb not null check(case when jsonb_typeof(edges)='array' then jsonb_array_length(edges)<=25 else false end),
  primary key(owner_id,artist_id,source)
);
alter table lde.similarity_cache enable row level security;
create policy similarity_cache_owner on lde.similarity_cache for all to authenticated
 using (owner_id=(select auth.uid())) with check (owner_id=(select auth.uid()));
revoke all on table lde.similarity_cache from public, anon, authenticated, service_role;

create function public.lde_similarity_read() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
 return coalesce((select jsonb_agg(jsonb_build_object(
   'seed',a.display_name,'seedId',c.seed_source_id,'source',c.source,'state','ok',
   'fetchedAt',c.fetched_at,'edges',c.edges) order by c.artist_id,c.source)
   from lde.similarity_cache c join lde.artists a on a.id=c.artist_id and a.owner_id=o
   where c.owner_id=o and c.fetched_at>now()-interval '30 days'),'[]'::jsonb);
end $$;

-- Trust boundary: a signed-in owner supplies provider evidence. The server
-- validates shape and ownership, not the truth of a remote provider response.
-- Never use this RPC as proof of provider verification by itself.
create function public.lde_similarity_put(p_seed text,p_source text,p_seed_id text,p_edges jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); aid bigint; n int; e jsonb; sid text; pattern text;
begin
 if p_seed is null or length(btrim(p_seed)) not between 1 and 300 or
    p_source is null or p_source not in ('deezer','listenbrainz') or p_seed_id is null or
    p_edges is null or jsonb_typeof(p_edges) is distinct from 'array' or
    pg_column_size(p_edges)>32768 then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
 if jsonb_array_length(p_edges)>25 then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
 pattern := case p_source when 'deezer' then '^[1-9][0-9]{0,19}$' else '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' end;
 if p_seed_id !~ pattern then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
 for e in select value from jsonb_array_elements(p_edges) loop
   if jsonb_typeof(e) is distinct from 'object' then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
   if (select count(*) from jsonb_object_keys(e))<>3 or
      jsonb_typeof(e->'artist') is distinct from 'string' or
      jsonb_typeof(e->'source') is distinct from 'string' or
      jsonb_typeof(e->'sourceArtistId') is distinct from 'string' or
      e->>'source' is distinct from p_source or
      length(btrim(e->>'artist')) not between 1 and 300 or
      lower(btrim(e->>'artist'))=lower(btrim(p_seed)) or
      e->>'sourceArtistId' !~ pattern or e->>'sourceArtistId'=p_seed_id
   then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
 end loop;
 if (select count(distinct value->>'sourceArtistId') from jsonb_array_elements(p_edges))<>jsonb_array_length(p_edges)
 then raise exception 'lde_invalid_similarity' using errcode='22023'; end if;
 perform lde._lock(o);
 select min(id),count(*) into aid,n from lde.artists where owner_id=o and display_name=p_seed;
 if n<>1 or not exists(select 1 from lde.owner_state where owner_id=o)
 then raise exception 'lde_similarity_seed_unavailable' using errcode='22023'; end if;
 if exists(select 1 from lde.similarity_cache where owner_id=o and artist_id=aid and source=p_source and fetched_at>now()-interval '30 days')
 then return jsonb_build_object('stored',false,'fresh',true); end if;
 -- Expired derived cache entries may be removed; listening rows are untouched.
 delete from lde.similarity_cache where owner_id=o and fetched_at<=now()-interval '30 days';
 if (select count(*) from lde.similarity_cache where owner_id=o)>=400
 then raise exception 'lde_similarity_capacity' using errcode='53400'; end if;
 perform lde._require_capacity();
 insert into lde.similarity_cache(owner_id,artist_id,source,seed_source_id,edges)
 values(o,aid,p_source,p_seed_id,p_edges);
 return jsonb_build_object('stored',true,'fresh',true);
end $$;
revoke all on function public.lde_similarity_read() from public,anon,authenticated,service_role;
revoke all on function public.lde_similarity_put(text,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.lde_similarity_read() to authenticated;
grant execute on function public.lde_similarity_put(text,text,text,jsonb) to authenticated;
commit;
