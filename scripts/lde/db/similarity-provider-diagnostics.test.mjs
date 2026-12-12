// Exercise the real transport with a local synthetic HTTP stub, never the network.
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";

test("S6.1 provider diagnostics preserve responses, bound retention and hide raw errors", {skip: skipUnlessPostgres()}, (t) => {
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("s61diag"); c.bootstrap(db);
  c.sql(`
    create schema lde_similarity_net;
    create type lde_similarity_net.http_header as (field varchar,value varchar);
    create type lde_similarity_net.http_response as (status integer,content_type varchar,headers lde_similarity_net.http_header[],content varchar);
    create table public.diag_stub(status int, content varchar, retry varchar, err text);
    insert into public.diag_stub values (200,'{"artists":[]}',null,null);
    create function lde_similarity_net.http_set_curlopt(varchar,varchar) returns boolean language sql as $$select true$$;
    create function lde_similarity_net.http_get(varchar,jsonb) returns lde_similarity_net.http_response language plpgsql as $$
    declare r public.diag_stub;
    begin
      select * into r from public.diag_stub;
      if r.err is not null then raise exception '%',r.err; end if;
      return row(r.status,'application/json',array[row('Retry-After',r.retry)::lde_similarity_net.http_header],r.content)::lde_similarity_net.http_response;
    end $$;
  `,{db});
  c.loadFile("supabase/ops/similarity-provider-diagnostics-s6-1.sql",db);
  const set=(status,content,retry=null,err=null)=>c.sql(
    `update public.diag_stub set status=${status},content=${lit(content)},retry=${retry===null?"null":lit(retry)},err=${err===null?"null":lit(err)};`,{db});
  const fetch=()=>c.sql("select lde._similarity_fetch('listenbrainz','identity','Synthetic Test Artist');",{db,json:true});
  const diag=outcome=>c.sql(`select row_to_json(d) from (select host,stage,outcome,http_status,category,retry_after_seconds,elapsed_ms from lde.similarity_provider_diagnostics where outcome=${lit(outcome)}) d;`,{db,json:true});
  assert.deepEqual(fetch(),{state:"ok",body:{artists:[]}});
  assert.equal(diag("ok").host,"musicbrainz.org");
  assert.equal(diag("ok").http_status,200);
  set(429,"private raw response","120");
  assert.deepEqual(fetch(),{state:"pause"});
  assert.equal(diag("pause").category,"http_rate_limit");
  assert.equal(Number(diag("pause").retry_after_seconds),120);
  set(503,"service unavailable","Wed, 21 Oct 2099 07:28:00 GMT");
  assert.deepEqual(fetch(),{state:"pause"});
  assert.equal(diag("pause").category,"http_unavailable");
  assert.ok(Number(diag("pause").retry_after_seconds)>0);
  set(200,"invalid json");
  assert.deepEqual(fetch(),{state:"failed"});
  assert.equal(diag("failed").category,"invalid_json");
  for(const [msg,cat] of [["Operation timed out: secret-test-url","transport_timeout"],["Could not resolve host: secret-test-url","transport_dns"],["SSL certificate problem: secret-test-url","transport_tls"],["Connection refused: secret-test-url","transport_connect"]]){
    set(200,"",null,msg);
    assert.deepEqual(fetch(),{state:"failed"});
    assert.equal(diag("failed").category,cat);
    assert.equal(diag("failed").http_status,null);
  }
  assert.ok(Number(diag("failed").elapsed_ms)>=0);
  assert.equal(Number(c.sql("select count(*) from lde.similarity_provider_diagnostics;",{db})),3);
  assert.doesNotMatch(c.sql("select row_to_json(d)::text from lde.similarity_provider_diagnostics d;",{db}),/secret-test-url|Synthetic Test Artist|private raw response/i);
  for(const role of ["anon","authenticated","service_role"]){
    assert.equal(c.sql(`select has_table_privilege(${lit(role)},'lde.similarity_provider_diagnostics','select') or has_function_privilege(${lit(role)},'lde._similarity_fetch(text,text,text)','execute');`,{db}),"f");
  }
  c.loadFile("supabase/ops/similarity-provider-diagnostics-s6-1-rollback.sql",db);
  assert.equal(c.sql("select to_regclass('lde.similarity_provider_diagnostics') is null;",{db}),"t");
  set(200,'{"artists":[]}');
  assert.deepEqual(fetch(),{state:"ok",body:{artists:[]}});
});
