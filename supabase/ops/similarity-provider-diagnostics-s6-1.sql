-- S6.1a: bounded private transport diagnostics; no provider policy or schedule change.
-- Apply only after S6 and owner approval. Do not edit the applied S6 files.
begin;
create table lde.similarity_provider_diagnostics (
 host text not null,
 stage text not null,
 outcome text not null check (outcome in ('ok','failed','pause')),
 checked_at timestamptz not null,
 http_status integer check (http_status between 100 and 599),
 category text not null check (category in ('ok','http_auth','http_forbidden','http_rate_limit','http_unavailable','http_other','response_too_large','invalid_json','provider_error','transport_timeout','transport_dns','transport_tls','transport_connect','transport_other','transport_config')),
 elapsed_ms integer not null check (elapsed_ms>=0),
 retry_after_seconds bigint check (retry_after_seconds>=0),
 primary key(host,stage,outcome),
 check ((host='api.deezer.com' and stage in ('identity','related')) or
        (host='musicbrainz.org' and stage in ('identity','links')) or
        (host='api.listenbrainz.org' and stage='related'))
);
alter table lde.similarity_provider_diagnostics enable row level security;
revoke all on lde.similarity_provider_diagnostics from public,anon,authenticated,service_role;

create or replace function lde._similarity_fetch(p_source text,p_stage text,p_value text) returns jsonb
language plpgsql set search_path=pg_catalog,lde_similarity_net,pg_temp as $$
declare uri text; params jsonb; r record; body jsonb;
 host_name text; outcome text:='failed'; category text:='transport_other';
 code integer; retry_seconds bigint; retry_text text; started timestamptz; elapsed integer;
 result jsonb:='{"state":"failed"}'; message text;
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
 elsif p_source='musicbrainz' and p_stage='links' and p_value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   -- S6: one artist's URL relationships (verified streaming links).
   uri:='https://musicbrainz.org/ws/2/artist/'||p_value;
   params:='{"inc":"url-rels","fmt":"json"}';
 else return '{"state":"failed"}'; end if;

 host_name:=case when p_source='deezer' then 'api.deezer.com'
   when p_source='listenbrainz' and p_stage='related' then 'api.listenbrainz.org'
   else 'musicbrainz.org' end;
 started:=clock_timestamp();
 begin
   if lde_similarity_net.http_set_curlopt('CURLOPT_TIMEOUT_MS','6000') is not true
     or lde_similarity_net.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS','3000') is not true
     or lde_similarity_net.http_set_curlopt('CURLOPT_USERAGENT','ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)') is not true
   then
     category:='transport_config';
   else
     -- Keep the S6 global spacing and bounded timeouts.
     perform pg_sleep(1.1);
     started:=clock_timestamp();
     select * into r from lde_similarity_net.http_get(uri::varchar,params);
     code:=case when r.status between 100 and 599 then r.status end;
     -- Only a validated delta-seconds or HTTP-date is retained, never raw headers.
     select max(h.value) into retry_text from unnest(r.headers) h
       where lower(h.field)='retry-after';
     if retry_text ~ '^[0-9]{1,9}$' then
       retry_seconds:=retry_text::bigint;
     elsif retry_text ~ '^[A-Za-z]{3}, [0-9]{2} [A-Za-z]{3} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$' then
       begin
         retry_seconds:=greatest(0,ceil(extract(epoch from (retry_text::timestamptz-clock_timestamp())))::bigint);
       exception when others then retry_seconds:=null;
       end;
     end if;
     if code in (401,403,429,503) then
       outcome:='pause';
       category:=case code when 401 then 'http_auth' when 403 then 'http_forbidden'
         when 429 then 'http_rate_limit' else 'http_unavailable' end;
       result:='{"state":"pause"}';
     elsif code is distinct from 200 then category:='http_other';
     elsif octet_length(r.content)>2000000 then category:='response_too_large';
     else
       begin
         body:=r.content::jsonb;
         if body is null or jsonb_typeof(body) not in ('object','array') then category:='invalid_json';
         elsif body ? 'error' then category:='provider_error';
         else outcome:='ok'; category:='ok'; result:=jsonb_build_object('state','ok','body',body);
         end if;
       exception when invalid_text_representation then category:='invalid_json';
       end;
     end if;
   end if;
 exception when others then
   -- SQLERRM can contain a query, artist or URL. Classify in memory only.
   message:=lower(SQLERRM);
   category:=case
     when message ~ 'timeout|timed out|operation too slow' then 'transport_timeout'
     when message ~ 'resolve host|resolve proxy|dns|name resolution' then 'transport_dns'
     when message ~ 'ssl|tls|certificate' then 'transport_tls'
     when message ~ 'connect|connection refused|network is unreachable' then 'transport_connect'
     else 'transport_other' end;
   outcome:='failed'; result:='{"state":"failed"}';
 end;
 elapsed:=greatest(0,least(2147483647,round(extract(epoch from (clock_timestamp()-started))*1000)))::integer;
 -- Fixed 5 host/stage pairs x 3 outcomes: at most 15 rows, no artist, URL,
 -- owner, payload, raw header or exception text. Keep last failure after success.
 begin
   insert into lde.similarity_provider_diagnostics(host,stage,outcome,checked_at,http_status,category,elapsed_ms,retry_after_seconds)
   values(host_name,p_stage,outcome,clock_timestamp(),code,category,elapsed,retry_seconds)
   on conflict on constraint similarity_provider_diagnostics_pkey do update set checked_at=excluded.checked_at,http_status=excluded.http_status,
     category=excluded.category,elapsed_ms=excluded.elapsed_ms,retry_after_seconds=excluded.retry_after_seconds;
 exception when others then
   -- A diagnostic write must not interrupt an otherwise usable response.
   null;
 end;
 return result;
end $$;
revoke all on function lde._similarity_fetch(text,text,text) from public,anon,authenticated,service_role;
commit;
