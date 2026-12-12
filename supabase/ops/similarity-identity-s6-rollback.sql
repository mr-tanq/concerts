-- =====================================================================
-- S6 rollback. OWNER APPROVAL REQUIRED. Restores the S4 behaviour exactly:
-- the S4 tick and the S4 transport (bodies copied verbatim from
-- similarity-refresh-core.sql and similarity-refresh-http.sql), drops the
-- S6 functions and columns, and removes only the cache rows whose identity
-- S6 decided by evidence (musicbrainz, fan_dominance): with S4 rules those
-- names are ambiguous again. Cache rows from before S6 and unique matches
-- stay. Listening data is not touched. Attempts recorded by S6 stay and
-- keep their cooldowns.
-- =====================================================================
begin;
delete from lde.similarity_cache where identity_evidence in ('musicbrainz','fan_dominance');
create or replace function lde.similarity_refresh_tick(p_limit integer default 6) returns jsonb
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
revoke all on function lde.similarity_refresh_tick(integer) from public,anon,authenticated,service_role;
create or replace function lde._similarity_fetch(p_source text,p_stage text,p_value text) returns jsonb
language plpgsql set search_path=pg_catalog,lde_similarity_net,pg_temp as $$
declare uri text; params jsonb; r record; body jsonb;
begin
 if p_value is null or length(p_value) not between 1 and 300 then return '{"state":"failed"}'; end if;
 if p_source='deezer' and p_stage='identity' then
   uri:='https://api.deezer.com/search/artist'; params:=jsonb_build_object('q',p_value,'limit','100');
 elsif p_source='deezer' and p_stage='related' and p_value ~ '^[1-9][0-9]{0,19}$' then
   uri:='https://api.deezer.com/artist/'||p_value||'/related'; params:='{"limit":"25"}';
 elsif p_source='listenbrainz' and p_stage='identity' then
   uri:='https://musicbrainz.org/ws/2/artist/';
   params:=jsonb_build_object('query','artist:"'||replace(replace(p_value,chr(92),chr(92)||chr(92)),'"',chr(92)||'"')||'"','fmt','json','limit','100');
 elsif p_source='listenbrainz' and p_stage='related' and p_value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   uri:='https://api.listenbrainz.org/1/lb-radio/artist/'||p_value;
   params:='{"mode":"easy","max_similar_artists":"25","max_recordings_per_artist":"1","pop_begin":"0","pop_end":"100"}';
 else return '{"state":"failed"}'; end if;
 perform lde_similarity_net.http_set_curlopt('CURLOPT_TIMEOUT_MS','6000');
 perform lde_similarity_net.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS','3000');
 perform lde_similarity_net.http_set_curlopt('CURLOPT_USERAGENT','ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)');
 -- Space even failed requests. The global tick lock serializes all requests.
 perform pg_sleep(1.1);
 select * into r from lde_similarity_net.http_get(uri::varchar,params);
 if r.status in (401,403,429,503) then return '{"state":"pause"}'; end if;
 if r.status<>200 or octet_length(r.content)>2000000 then return '{"state":"failed"}'; end if;
 body:=r.content::jsonb;
 if body ? 'error' then return '{"state":"failed"}'; end if;
 return jsonb_build_object('state','ok','body',body);
 exception when others then
   -- Do not propagate provider error text, query strings or artist names.
   return '{"state":"failed"}';
end $$;
revoke all on function lde._similarity_fetch(text,text,text) from public,anon,authenticated,service_role;
drop function lde._similarity_resolve_deezer(text,jsonb,jsonb);
drop function lde._similarity_deezer_links(text,jsonb);
alter table lde.similarity_refresh_attempts drop column reason;
alter table lde.similarity_cache drop column identity_evidence;
commit;
