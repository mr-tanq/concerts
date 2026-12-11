import test from "node:test";
import assert from "node:assert/strict";
import {Cluster,skipUnlessPostgres,lit} from "./pg-harness.mjs";
const A="00000000-0000-4000-8000-0000000000a1",B="00000000-0000-4000-8000-0000000000b2";
test("review-only similarity storage: no API grants, owner isolation, uniqueness and deletion", {skip:skipUnlessPostgres()},t=>{
 const c=new Cluster();t.after(()=>c.stop());const db=c.createDb("similarity");c.bootstrap(db);
 c.loadFile("supabase/ops/similarity-cache-draft.sql",db);
 c.sql("insert into auth.users(id) values ("+lit(A)+"),("+lit(B)+"); insert into lde.owner_state(owner_id) values ("+lit(A)+"),("+lit(B)+");",{db});
 const add="insert into lde.similarity_cache(owner_id,seed_key,seed_display,source,seed_source_id,fetched_at,edges) values ("+lit(A)+",'synthetic','Synthetic','deezer','1',now(),'[]');";
 c.sql(add,{db});assert.match(c.sqlError(add,{db}),/duplicate key/);
 for(const role of ["anon","authenticated","service_role"]){
  assert.equal(c.sql("select has_table_privilege("+lit(role)+",'lde.similarity_cache','select');",{db}),"f");
  assert.match(c.asError(role,"select * from lde.similarity_cache;",{db,sub:A}),/permission denied/);
 }
 c.sql("grant usage on schema lde to authenticated; grant select,insert,update on lde.similarity_cache to authenticated;",{db});
 assert.equal(c.as("authenticated","select count(*) from lde.similarity_cache;",{db,sub:A}),"1");
 assert.equal(c.as("authenticated","select count(*) from lde.similarity_cache;",{db,sub:B}),"0");
 assert.match(c.asError("authenticated",add,{db,sub:B}),/row-level security/);
 c.sql("delete from lde.owner_state where owner_id="+lit(A),{db});
 assert.equal(c.sql("select count(*) from lde.similarity_cache",{db}),"0");
 assert.equal(c.sql("select count(*) from lde.listens",{db}),"0");
});
