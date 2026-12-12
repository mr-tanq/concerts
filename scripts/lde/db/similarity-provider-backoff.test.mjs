// Real SQL with synthetic provider transport; no external requests.
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

test("S6.1b backoff respects Retry-After, escalates, defers and preserves data", {skip: skipUnlessPostgres()}, (t)=>{
 const c=new Cluster(); t.after(()=>c.stop());
 const db=c.createDb("s61backoff"); c.bootstrap(db);
 const A="00000000-0000-4000-8000-0000000000a7";
 const q=(sql,json=false)=>c.sql(sql,{db,json});
 q("insert into auth.users(id) values ("+lit(A)+");");
 const o=owner(c,db,A);
 o.importAll([row("s61-one",{artist:"Echo Valley",track:"Track 1"}),row("s61-two",{artist:"Echo Valley",track:"Track 2"})]);
 o.rebuild();
 c.loadFile("supabase/ops/similarity-cache-deploy.sql",db);
 q(`
 create schema lde_similarity_net;
 create type lde_similarity_net.http_header as (field varchar,value varchar);
 create type lde_similarity_net.http_response as (status integer,content_type varchar,headers lde_similarity_net.http_header[],content varchar);
 create table public.backoff_stub(status int, retry varchar);
 insert into public.backoff_stub values (503,'1');
 create table public.backoff_calls(uri text);
 create function lde_similarity_net.http_set_curlopt(varchar,varchar) returns boolean language sql as $$select true$$;
 create function lde_similarity_net.http_get(varchar,jsonb) returns lde_similarity_net.http_response language plpgsql as $$
 declare r public.backoff_stub;
 begin
   insert into public.backoff_calls values($1);
   if $1 like 'https://api.deezer.com/%' then
     return row(200,'application/json',array[]::lde_similarity_net.http_header[],'{"data":[{"id":111,"name":"Echo Valley","nb_fan":900000},{"id":222,"name":"Echo Valley","nb_fan":300}]}')::lde_similarity_net.http_response;
   end if;
   select * into r from public.backoff_stub;
   return row(r.status,'application/json',array[row('Retry-After',r.retry)::lde_similarity_net.http_header],case when r.status=200 then '{"artists":[]}' else '{}' end)::lde_similarity_net.http_response;
 end $$;
 create function lde._similarity_fetch(p_source text,p_stage text,p_value text) returns jsonb language sql as $$select '{"state":"failed"}'::jsonb$$;
 `);
 c.loadFile("supabase/ops/similarity-refresh-core.sql",db);
 c.loadFile("supabase/ops/similarity-identity-s6-http.sql",db);
 c.loadFile("supabase/ops/similarity-identity-s6.sql",db);
 c.loadFile("supabase/ops/similarity-provider-diagnostics-s6-1.sql",db);
 q(`insert into lde.similarity_refresh_config(owner_id,enabled,next_tick) values (${lit(A)},true,now()) on conflict(owner_id) do update set enabled=true,next_tick=now();
 insert into lde.similarity_refresh_attempts(owner_id,artist_id,source,state,next_attempt_at,reason)
 select ${lit(A)},id,'deezer','ambiguous',now(),'s6_reevaluate' from lde.artists where owner_id=${lit(A)} and display_name='Echo Valley';`);
 c.loadFile("supabase/ops/similarity-provider-backoff-s6-1.sql",db);
 for(const [status,retry,n,want] of [[503,1,1,300],[503,1,2,600],[429,7200,1,7200],[403,1,1,86400],[401,100000,1,100000],[null,null,20,3600]]){
   assert.equal(Number(q(`select lde._similarity_backoff_seconds(${status},${retry},${n});`)),want);
 }
 const tick=q("select lde.similarity_refresh_tick(6);",true);
 assert.equal(tick.failed,0);
 assert.ok(tick.deferred>=1);
 assert.equal(q("select state||':'||reason from lde.similarity_refresh_attempts where source='deezer';"),"ambiguous:s6_reevaluate");
 assert.equal(q("select listenbrainz_pause_until>now()+interval '4 minutes' and listenbrainz_pause_until<now()+interval '6 minutes' from lde.similarity_refresh_config;"),"t");
 assert.equal(Number(q("select count(*) from lde.similarity_cache;")),0);
 const count=()=>Number(q("select count(*) from public.backoff_calls where uri like 'https://musicbrainz.org/%';"));
 const fetch=()=>q("select lde._similarity_fetch_backoff('listenbrainz','identity','Echo Valley');",true);
 const before=count();
 assert.equal(fetch().state,"pause");
 assert.equal(count(),before,"active host cooldown sends no request");
 q("update lde.similarity_provider_backoff set retry_at=now()-interval '1 second';");
 assert.equal(fetch().state,"pause");
 assert.equal(q("select failures from lde.similarity_provider_backoff where host='musicbrainz.org';"),"2");
 assert.equal(q("select retry_at>now()+interval '9 minutes' from lde.similarity_provider_backoff where host='musicbrainz.org';"),"t");
 q("update lde.similarity_provider_backoff set retry_at=now()-interval '1 second'; update public.backoff_stub set status=200,retry=null;");
 assert.equal(fetch().state,"ok");
 assert.equal(Number(q("select count(*) from lde.similarity_provider_backoff where host='musicbrainz.org';")),0);
 for(const role of ["anon","authenticated","service_role"]){
   assert.equal(q(`select has_table_privilege(${lit(role)},'lde.similarity_provider_backoff','select') or has_function_privilege(${lit(role)},'lde._similarity_fetch_backoff(text,text,text)','execute');`),"f");
 }
 c.loadFile("supabase/ops/similarity-provider-backoff-s6-1-rollback.sql",db);
 assert.equal(q("select to_regclass('lde.similarity_provider_backoff') is null;"),"t");
 assert.equal(q("select state||':'||reason from lde.similarity_refresh_attempts where source='deezer';"),"ambiguous:s6_reevaluate");
});
