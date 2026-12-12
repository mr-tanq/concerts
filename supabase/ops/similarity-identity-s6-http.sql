-- S6 private transport: adds one read-only MusicBrainz lookup (an artist's
-- URL relationships, for verified Deezer links). Load after
-- similarity-refresh-http.sql and before similarity-identity-s6.sql.
-- OWNER APPROVAL REQUIRED. No credentials. Same host list as before:
-- api.deezer.com, musicbrainz.org, api.listenbrainz.org.
-- Only a public MusicBrainz artist ID (a UUID) is sent by the new stage.
begin;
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
 elsif p_source='musicbrainz' and p_stage='links' and p_value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   -- S6: one artist's URL relationships (verified streaming links).
   uri:='https://musicbrainz.org/ws/2/artist/'||p_value;
   params:='{"inc":"url-rels","fmt":"json"}';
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
commit;
