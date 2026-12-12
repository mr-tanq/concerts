-- S6.1b: adaptive provider backoff after S6.1a. Owner approval required.
-- Preserve existing cooldowns on installation; no requeue or data deletion.
begin;
create table lde.similarity_provider_backoff (
 host text primary key check (host in ('api.deezer.com','musicbrainz.org','api.listenbrainz.org')),
 failures integer not null check (failures between 0 and 20),
 retry_at timestamptz not null
);
alter table lde.similarity_provider_backoff enable row level security;
revoke all on lde.similarity_provider_backoff from public,anon,authenticated,service_role;

create function lde._similarity_backoff_seconds(p_status integer,p_retry bigint,p_failures integer) returns bigint
language sql immutable set search_path=pg_catalog,pg_temp as $$
 select greatest(coalesce(p_retry,0),case when p_status in (401,403) then 86400::bigint
 else least(3600::bigint,300::bigint * (1::bigint << least(4,greatest(0,coalesce(p_failures,1)-1)))) end)
$$;

-- Caller holds the existing global tick lock. Never retry in the same call.
-- Separate streaks per actual host; retain the existing shared MB/LB config
-- gate as an additional conservative safeguard.
create function lde._similarity_fetch_backoff(p_source text,p_stage text,p_value text) returns jsonb
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare h text; prior record; reply jsonb; started timestamptz; d record; n int; until_at timestamptz;
begin
 h:=case when p_source='deezer' then 'api.deezer.com'
   when p_source='listenbrainz' and p_stage='related' then 'api.listenbrainz.org'
   else 'musicbrainz.org' end;
 select * into prior from lde.similarity_provider_backoff where host=h;
 if found and prior.retry_at>clock_timestamp() then
   return jsonb_build_object('state','pause','retry_at',prior.retry_at);
 end if;
 started:=clock_timestamp();
 reply:=lde._similarity_fetch(p_source,p_stage,p_value);
 if reply->>'state'='ok' then
   delete from lde.similarity_provider_backoff where host=h;
   return reply;
 end if;
 select http_status,retry_after_seconds into d from lde.similarity_provider_diagnostics
 where host=h and stage=p_stage and outcome=reply->>'state' and checked_at>=started;
 n:=least(20,coalesce(prior.failures,0)+1);
 until_at:=clock_timestamp()+make_interval(secs=>lde._similarity_backoff_seconds(d.http_status,d.retry_after_seconds,n)::double precision);
 insert into lde.similarity_provider_backoff(host,failures,retry_at) values(h,n,until_at)
 on conflict(host) do update set failures=excluded.failures,retry_at=excluded.retry_at;
 return jsonb_build_object('state','pause','retry_at',until_at);
end $$;

create or replace function lde.similarity_refresh_tick(p_limit integer default 6) returns jsonb
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare c record; t record; reply jsonb; mbreply jsonb; identity jsonb; mbidentity jsonb; mb jsonb; edges jsonb;
        state text; sid text; evidence text; why text; mbid text; retry_at timestamptz; deferred int:=0;
        attempted int:=0; stored int:=0; failed int:=0; requests int:=0; paused text[]:='{}'; affected int;
        lim int:=least(6,greatest(1,coalesce(p_limit,6)));
        budget constant int:=12;  -- provider requests per tick; an attempt uses at most 4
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
     if attempted>=lim or requests+4>budget then exit; end if;
     if t.source=any(paused) then continue; end if;
     if not exists(select 1 from lde.similarity_refresh_config where owner_id=c.owner_id and enabled) then exit; end if;
     attempted:=attempted+1; state:='failed'; sid:=null; edges:=null; evidence:=null; why:=null; mb:=null; mbid:=null; retry_at:=null;
     -- Only an authenticated-owner-approved seed name goes to the public
     -- catalogue. No owner ID, counts, history, credentials or private URL.
     requests:=requests+1;
     reply:=lde._similarity_fetch_backoff(t.source,'identity',t.display_name);
     if reply->>'state'='ok' then
       if t.source='deezer' then
         identity:=lde._similarity_resolve_deezer(t.display_name,reply->'body',null);
         if identity->>'state'='needs_evidence' then
           -- MusicBrainz evidence (shares the listenbrainz pause: same host).
           if 'listenbrainz'=any(paused) or exists(select 1 from lde.similarity_refresh_config
                where owner_id=c.owner_id and listenbrainz_pause_until>now()) then
             mb:='{"state":"pause"}';
             select listenbrainz_pause_until into retry_at from lde.similarity_refresh_config where owner_id=c.owner_id;
           else
             select seed_source_id into mbid from lde.similarity_cache
             where owner_id=c.owner_id and artist_id=t.id and source='listenbrainz';
             if mbid is null then
               requests:=requests+1;
               mbreply:=lde._similarity_fetch_backoff('listenbrainz','identity',t.display_name);
               if mbreply->>'state'='ok' then
                 mbidentity:=lde._similarity_identity('listenbrainz',t.display_name,mbreply->'body');
                 if mbidentity->>'state'='ok' then mbid:=mbidentity->>'id';
                 else mb:=jsonb_build_object('state',coalesce(mbidentity->>'state','failed')); end if;
               else mb:=jsonb_build_object('state',coalesce(mbreply->>'state','failed')); end if;
             end if;
             if mbid is not null then
               requests:=requests+1;
               mbreply:=lde._similarity_fetch_backoff('musicbrainz','links',mbid);
               if mbreply->>'state'='ok' and lde._similarity_deezer_links(mbid,mbreply->'body') is not null then
                 mb:=jsonb_build_object('state','ok','links',to_jsonb(lde._similarity_deezer_links(mbid,mbreply->'body')));
               else mb:=jsonb_build_object('state',case when mbreply->>'state'='pause' then 'pause' else 'failed' end); end if;
             end if;
             if mb->>'state'='pause' and not 'listenbrainz'=any(paused) then
               paused:=array_append(paused,'listenbrainz');
               update lde.similarity_refresh_config set listenbrainz_pause_until=greatest(listenbrainz_pause_until,(mbreply->>'retry_at')::timestamptz)
               where owner_id=c.owner_id returning listenbrainz_pause_until into retry_at;
             end if;
           end if;
           identity:=lde._similarity_resolve_deezer(t.display_name,reply->'body',mb);
         end if;
       else
         identity:=lde._similarity_identity(t.source,t.display_name,reply->'body');
         if identity->>'state'='ok' then identity:=identity||'{"evidence":"unique"}'::jsonb; end if;
       end if;
       state:=coalesce(identity->>'state','failed'); why:=identity->>'reason';
       if state='ok' then
         sid:=identity->>'id'; evidence:=identity->>'evidence';
         requests:=requests+1;
         reply:=lde._similarity_fetch_backoff(t.source,'related',sid);
         state:='failed';
         if reply->>'state'='ok' then
           edges:=lde._similarity_edges(t.source,t.display_name,sid,reply->'body');
           if edges is not null then state:='ok'; end if;
         end if;
       end if;
     end if;
     if reply->>'state'='pause' then
       retry_at:=(reply->>'retry_at')::timestamptz;
       paused:=array_append(paused,t.source);
       update lde.similarity_refresh_config
       set deezer_pause_until=case when t.source='deezer' then greatest(deezer_pause_until,retry_at) else deezer_pause_until end,
           listenbrainz_pause_until=case when t.source='listenbrainz' then greatest(listenbrainz_pause_until,retry_at) else listenbrainz_pause_until end
       where owner_id=c.owner_id;
     end if;
     if not exists(select 1 from lde.similarity_refresh_config where owner_id=c.owner_id and enabled) then exit; end if;
     if not exists(select 1 from lde.artists where id=t.id and owner_id=c.owner_id) then continue; end if;
     if state='ok' and (select count(*) from lde.similarity_cache where owner_id=c.owner_id)<400 then
       insert into lde.similarity_cache(owner_id,artist_id,source,seed_source_id,fetched_at,edges,identity_evidence)
       values(c.owner_id,t.id,t.source,sid,clock_timestamp(),edges,evidence) on conflict do nothing;
       get diagnostics affected=row_count; stored:=stored+affected;
       delete from lde.similarity_refresh_attempts where owner_id=c.owner_id and artist_id=t.id and source=t.source;
     elsif retry_at is not null then
       -- An outage is not an identity decision. Keep prior state/reason and
       -- only move the due time; new attempts remain unverified.
       deferred:=deferred+1;
       insert into lde.similarity_refresh_attempts(owner_id,artist_id,source,state,next_attempt_at,reason)
       values(c.owner_id,t.id,t.source,case when why='evidence_unavailable' then 'ambiguous' else 'failed' end,greatest(now()+interval '2 minutes',retry_at),case when why='evidence_unavailable' then why end)
       on conflict(owner_id,artist_id,source) do update set next_attempt_at=greatest(lde.similarity_refresh_attempts.next_attempt_at,excluded.next_attempt_at);
     else
       failed:=failed+1;
       insert into lde.similarity_refresh_attempts(owner_id,artist_id,source,state,next_attempt_at,reason)
       values(c.owner_id,t.id,t.source,case when state in ('ambiguous','not_found') then state else 'failed' end,
          now()+case when state in ('ambiguous','not_found') then interval '30 days' else interval '1 day' end,
          case when state in ('ambiguous','not_found','failed') then why end)
       on conflict(owner_id,artist_id,source) do update set state=excluded.state,next_attempt_at=excluded.next_attempt_at,reason=excluded.reason;
     end if;
   end loop;
   update lde.similarity_refresh_config set next_tick=case when attempted>0 then now()+interval '2 minutes' else
     least(now()+interval '12 hours',greatest(now()+interval '2 minutes',
       least(case when deezer_pause_until>now() then deezer_pause_until end,
             case when listenbrainz_pause_until>now() then listenbrainz_pause_until end,
             (select min(r.next_attempt_at) from lde.similarity_refresh_attempts r where r.owner_id=c.owner_id and r.next_attempt_at>now()),
             now()+interval '12 hours'))) end
   where owner_id=c.owner_id and enabled;
   if attempted>=lim or requests+4>budget then exit; end if;
 end loop;
 return jsonb_build_object('attempted',attempted,'stored',stored,'failed',failed,'deferred',deferred,'requests',requests);
end $$;

revoke all on function lde._similarity_backoff_seconds(integer,bigint,integer),lde._similarity_fetch_backoff(text,text,text),lde.similarity_refresh_tick(integer) from public,anon,authenticated,service_role;
commit;
