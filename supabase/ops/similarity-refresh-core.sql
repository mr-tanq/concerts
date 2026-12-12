-- S4 private automatic refresh. Load after S3 and the private transport.
-- Nothing scheduled or enabled by installing this file.
begin;
create table lde.similarity_refresh_config(
 owner_id uuid primary key references lde.owner_state(owner_id) on delete cascade,
 enabled boolean not null default false,
 next_tick timestamptz not null default now(),
 deezer_pause_until timestamptz,
 listenbrainz_pause_until timestamptz
);
create table lde.similarity_refresh_attempts(
 owner_id uuid not null references lde.owner_state(owner_id) on delete cascade,
 artist_id bigint not null references lde.artists(id) on delete cascade,
 source text not null check(source in ('deezer','listenbrainz')),
 state text not null check(state in ('failed','ambiguous','not_found')),
 next_attempt_at timestamptz not null,
 primary key(owner_id,artist_id,source)
);
alter table lde.similarity_refresh_config enable row level security;
alter table lde.similarity_refresh_attempts enable row level security;
create policy similarity_refresh_config_owner on lde.similarity_refresh_config for all to authenticated
 using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create policy similarity_refresh_attempts_owner on lde.similarity_refresh_attempts for all to authenticated
 using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
revoke all on lde.similarity_refresh_config,lde.similarity_refresh_attempts from public,anon,authenticated,service_role;

create function lde._similarity_key(n text) returns text
language sql immutable set search_path=pg_catalog,pg_temp as $$
 select lower(regexp_replace(btrim(n),'\s+',' ','g'));
$$;

create function lde._similarity_identity(p_source text,p_name text,p_body jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog,pg_temp as $$
declare rows jsonb; sid text; n int; pattern text;
begin
 if p_source not in ('deezer','listenbrainz') or p_name is null or p_body is null or p_body ? 'error'
 then return '{"state":"failed"}'; end if;
 rows:=p_body->(case when p_source='deezer' then 'data' else 'artists' end);
 if jsonb_typeof(rows) is distinct from 'array' then return '{"state":"failed"}'; end if;
 pattern:=case when p_source='deezer' then '^[1-9][0-9]{0,19}$' else '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' end;
 select min(v->>'id'),count(distinct v->>'id') into sid,n
 from jsonb_array_elements(rows) v
 where lde._similarity_key(v->>'name')=lde._similarity_key(p_name) and v->>'id' ~ pattern;
 return case when n=1 then jsonb_build_object('state','ok','id',sid)
 when n=0 then '{"state":"not_found"}'::jsonb else '{"state":"ambiguous"}'::jsonb end;
end $$;

create function lde._similarity_edges(p_source text,p_name text,p_id text,p_body jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog,pg_temp as $$
declare entries jsonb; pattern text; result jsonb;
begin
 if p_source not in ('deezer','listenbrainz') or p_body is null or p_body ? 'error' then return null; end if;
 if p_source='deezer' then
   if jsonb_typeof(p_body->'data') is distinct from 'array' then return null; end if;
   if exists(select 1 from jsonb_array_elements(p_body->'data') v where jsonb_typeof(v) is distinct from 'object' or
      coalesce(v->>'id','') !~ '^[1-9][0-9]{0,19}$' or jsonb_typeof(v->'name') is distinct from 'string')
   then return null; end if;
   entries:=p_body->'data'; pattern:='^[1-9][0-9]{0,19}$';
 else
   pattern:='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
   if jsonb_typeof(p_body) is distinct from 'object' then return null; end if;
   if exists(select 1 from jsonb_each(p_body) x where x.key !~ pattern or jsonb_typeof(x.value) is distinct from 'array')
   then return null; end if;
   select coalesce(jsonb_agg(jsonb_build_object('id',x.key,'name',y.name)),'[]') into entries
   from jsonb_each(p_body) x cross join lateral (
     select min(v->>'similar_artist_name') as name
     from jsonb_array_elements(x.value) v
     where v->>'similar_artist_mbid'=x.key and jsonb_typeof(v->'similar_artist_name')='string'
     having count(distinct v->>'similar_artist_name')=1
   ) y;
 end if;
 -- Preserve only exact provider IDs and names. Skip conflicting IDs/names,
 -- self-edges, and unreasonably long values; never manufacture a score.
 with ids as (
   select v->>'id' as id,min(v->>'name') as name
   from jsonb_array_elements(entries) v
   where v->>'id' ~ pattern and v->>'id'<>p_id and length(btrim(v->>'name')) between 1 and 300
     and lde._similarity_key(v->>'name')<>lde._similarity_key(p_name)
   group by v->>'id' having count(distinct lde._similarity_key(v->>'name'))=1
 ), names as (
   select min(id) as id,min(name) as name from ids group by lde._similarity_key(name) having count(*)=1
 ), chosen as (
   select * from names order by name,id limit 25
 )
 select coalesce(jsonb_agg(jsonb_build_object('artist',name,'source',p_source,'sourceArtistId',id) order by name,id),'[]') into result from chosen;
 return result;
end $$;

create function lde.similarity_refresh_tick(p_limit integer default 6) returns jsonb
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare c record; t record; reply jsonb; identity jsonb; edges jsonb; state text; sid text;
        attempted int:=0; stored int:=0; failed int:=0; paused text[]:='{}'; affected int;
        lim int:=least(6,greatest(1,coalesce(p_limit,6)));
begin
 if not pg_try_advisory_xact_lock(hashtextextended('lde-similarity-refresh',0)) then return '{"busy":true}'; end if;
 if not exists(select 1 from lde.similarity_refresh_config where enabled and next_tick<=now())
 then return '{"attempted":0,"stored":0,"failed":0}'; end if;
 perform lde._require_capacity();
 for c in select cfg.owner_id,s.active_build_id from lde.similarity_refresh_config cfg
    join lde.owner_state s on s.owner_id=cfg.owner_id
    where cfg.enabled and cfg.next_tick<=now() and s.active_build_id is not null order by cfg.owner_id
 loop
   delete from lde.similarity_refresh_attempts where owner_id=c.owner_id and next_attempt_at<now()-interval '90 days';
   delete from lde.similarity_cache where owner_id=c.owner_id and fetched_at<=now()-interval '30 days';
   for t in
     with totals as (
       select a.artist_id,sum(a.plays_counted) as total,
        coalesce(sum(a.plays_counted) filter(where a.day_utc>=current_date-89),0) as recent
       from lde.agg_daily_artist a where a.build_id=c.active_build_id
       group by a.artist_id having sum(a.plays_counted)>0
     ), seeds as (
       (select artist_id from totals order by total desc,artist_id limit 100)
       union (select artist_id from totals where recent>0 order by recent desc,artist_id limit 40)
     )
     select a.id,a.display_name,p.source
     from seeds s join totals q using(artist_id)
     join lde.artists a on a.id=s.artist_id and a.owner_id=c.owner_id
     cross join (values('deezer'),('listenbrainz')) p(source)
     join lde.similarity_refresh_config cfg on cfg.owner_id=c.owner_id
     left join lde.similarity_cache sc on sc.owner_id=c.owner_id and sc.artist_id=a.id and sc.source=p.source
     left join lde.similarity_refresh_attempts r on r.owner_id=c.owner_id and r.artist_id=a.id and r.source=p.source
     where length(a.display_name) between 1 and 300 and sc.artist_id is null
       and coalesce(r.next_attempt_at,'-infinity')<=now()
       and coalesce(case when p.source='deezer' then cfg.deezer_pause_until else cfg.listenbrainz_pause_until end,'-infinity')<=now()
     order by q.total desc,q.recent desc,a.id,p.source limit lim
   loop
     if attempted>=lim then exit; end if;
     if t.source=any(paused) then continue; end if;
     if not exists(select 1 from lde.similarity_refresh_config where owner_id=c.owner_id and enabled) then exit; end if;
     attempted:=attempted+1; state:='failed'; sid:=null; edges:=null;
     -- Only an authenticated-owner-approved seed name goes to the public
     -- catalogue. No owner ID, counts, history, credentials or private URL.
     reply:=lde._similarity_fetch(t.source,'identity',t.display_name);
     if reply->>'state'='ok' then
       identity:=lde._similarity_identity(t.source,t.display_name,reply->'body');
       state:=coalesce(identity->>'state','failed');
       if state='ok' then
         sid:=identity->>'id';
         reply:=lde._similarity_fetch(t.source,'related',sid);
         state:='failed';
         if reply->>'state'='ok' then
           edges:=lde._similarity_edges(t.source,t.display_name,sid,reply->'body');
           if edges is not null then state:='ok'; end if;
         end if;
       end if;
     end if;
     if reply->>'state'='pause' then
       paused:=array_append(paused,t.source);
       update lde.similarity_refresh_config
       set deezer_pause_until=case when t.source='deezer' then now()+interval '1 day' else deezer_pause_until end,
           listenbrainz_pause_until=case when t.source='listenbrainz' then now()+interval '1 day' else listenbrainz_pause_until end
       where owner_id=c.owner_id;
     end if;
     if not exists(select 1 from lde.similarity_refresh_config where owner_id=c.owner_id and enabled) then exit; end if;
     if not exists(select 1 from lde.artists where id=t.id and owner_id=c.owner_id) then continue; end if;
     if state='ok' and (select count(*) from lde.similarity_cache where owner_id=c.owner_id)<400 then
       insert into lde.similarity_cache(owner_id,artist_id,source,seed_source_id,fetched_at,edges)
       values(c.owner_id,t.id,t.source,sid,clock_timestamp(),edges) on conflict do nothing;
       get diagnostics affected=row_count; stored:=stored+affected;
       delete from lde.similarity_refresh_attempts where owner_id=c.owner_id and artist_id=t.id and source=t.source;
     else
       failed:=failed+1;
       insert into lde.similarity_refresh_attempts(owner_id,artist_id,source,state,next_attempt_at)
       values(c.owner_id,t.id,t.source,case when state in ('ambiguous','not_found') then state else 'failed' end,
          now()+case when state in ('ambiguous','not_found') then interval '30 days' else interval '1 day' end)
       on conflict(owner_id,artist_id,source) do update set state=excluded.state,next_attempt_at=excluded.next_attempt_at;
     end if;
   end loop;
   update lde.similarity_refresh_config set next_tick=now()+case when attempted=0 then interval '12 hours' else interval '2 minutes' end
   where owner_id=c.owner_id and enabled;
   if attempted>=lim then exit; end if;
 end loop;
 return jsonb_build_object('attempted',attempted,'stored',stored,'failed',failed);
end $$;
revoke all on function lde._similarity_key(text),lde._similarity_identity(text,text,jsonb),lde._similarity_edges(text,text,text,jsonb),lde.similarity_refresh_tick(integer) from public,anon,authenticated,service_role;
commit;
