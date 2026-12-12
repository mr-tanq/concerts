import test from "node:test";
import assert from "node:assert/strict";
import {Cluster,skipUnlessPostgres,lit} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
const A="00000000-0000-4000-8000-00000000000a",B="00000000-0000-4000-8000-00000000000b";
test("private refresh: active build seeds, no auth grants, fresh cache, outage and ambiguity",{skip:skipUnlessPostgres()},t=>{
 const c=new Cluster();t.after(()=>c.stop());const db=c.createDb("simrefresh");c.bootstrap(db);
 c.sql("insert into auth.users(id) values ("+lit(A)+"),("+lit(B)+");",{db});
 for(const id of [A,B]){
  const o=owner(c,db,id);
  o.importAll([row("seed-"+id,{artist:"Synthetic Seed",track:"Synthetic Track"})]);o.rebuild();
 }
 c.loadFile("supabase/ops/similarity-cache-deploy.sql",db);
 c.sql("create function lde._similarity_fetch(s text,p text,v text) returns jsonb language sql as $$ select case when s='listenbrainz' then '{\"state\":\"pause\"}'::jsonb when p='identity' then '{\"state\":\"ok\",\"body\":{\"data\":[{\"id\":1,\"name\":\"Synthetic Seed\"}]}}'::jsonb else '{\"state\":\"ok\",\"body\":{\"data\":[{\"id\":2,\"name\":\"Synthetic Related\"}]}}'::jsonb end $$; revoke all on function lde._similarity_fetch(text,text,text) from public,anon,authenticated,service_role;",{db});
 c.loadFile("supabase/ops/similarity-refresh-core.sql",db);
 const run=()=>c.sql("select lde.similarity_refresh_tick(6);",{db,json:true});
 assert.equal(run().attempted,0);
 c.sql("insert into lde.similarity_refresh_config(owner_id,enabled) values ("+lit(A)+",true),("+lit(B)+",false);",{db});
 const before=c.sql("select count(*) from lde.listens;",{db});
 assert.deepEqual(run(),{attempted:2,stored:1,failed:1});
 const read="select public.lde_similarity_read();";
 assert.equal(c.as("authenticated",read,{db,sub:A,json:true})[0].edges[0].artist,"Synthetic Related");
 assert.deepEqual(c.as("authenticated",read,{db,sub:B,json:true}),[]);
 assert.equal(c.sql("select count(*) from lde.listens;",{db}),before);
 c.sql("update lde.similarity_refresh_config set next_tick=now();",{db});
 assert.equal(run().attempted,0);
 assert.match(c.asError("authenticated","select lde.similarity_refresh_tick(6);",{db,sub:A})||"",/permission denied/);
 assert.equal(c.sql("select lde._similarity_identity('deezer','Synthetic Seed','{\"data\":[{\"id\":1,\"name\":\"Synthetic Seed\"},{\"id\":2,\"name\":\"Synthetic Seed\"}]}'::jsonb)->>'state';",{db}),"ambiguous");
 assert.equal(c.sql("select lde._similarity_edges('deezer','Synthetic Seed','1','{\"error\":{}}') is null;",{db}),"t");
 assert.deepEqual(c.sql("select lde._similarity_edges('listenbrainz','Seed','11111111-1111-1111-1111-111111111111','{\"22222222-2222-2222-2222-222222222222\":[{\"similar_artist_mbid\":\"22222222-2222-2222-2222-222222222222\",\"similar_artist_name\":\"Synthetic B\"}]}'::jsonb);",{db,json:true}),[{artist:"Synthetic B",source:"listenbrainz",sourceArtistId:"22222222-2222-2222-2222-222222222222"}]);
});
