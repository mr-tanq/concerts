import test from "node:test";
import assert from "node:assert/strict";
import {Cluster,skipUnlessPostgres,lit} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
import {vaultSnapshotSql,bindVaultSnapshot} from "../reconciliation/vault-review.mjs";

const A="00000000-0000-4000-8000-000000000a31";
const B="00000000-0000-4000-8000-000000000a32";
const mbid="12345678-1234-1234-1234-123456789abc";
const other="12345678-1234-1234-1234-123456789abd";
function lf(seed,artist,track="Synthetic Song",over={}){
  return row(seed,{artist,track,ts_basis:"start",ms_played:null,reason_start:null,
    reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null,
    ...over});
}

test("canonical history: durable owner-reviewed recording identities, stale evidence, undo and deletion",
  {skip:skipUnlessPostgres()}, async t=>{
    const c=new Cluster();t.after(()=>c.stop());
    const db=c.createDb("canonical_identity");c.bootstrap(db);
    const q=(sql,json=false)=>c.sql(sql,{db,json});
    const err=sql=>c.sqlError(sql,{db});
    q("insert into auth.users(id) values ("+lit(A)+"),("+lit(B)+");");
    const a=owner(c,db,A),b=owner(c,db,B);
    const fromRow=lf("alias","Synthetic Alias","Synthetic Song",{uri:"mbid:track="+mbid});
    const toRow=lf("main","Synthetic Main","Synthetic Song",{uri:"mbid:track="+mbid});
    a.importAll([fromRow,toRow,
      lf("remaster","Synthetic Main","Synthetic Song - Remastered"),
      lf("conflict","Synthetic Conflict","Synthetic Song",{uri:"mbid:track="+other})
    ],{source:"lastfm_export"});
    b.importAll([lf("foreign","Synthetic Foreign")],{source:"lastfm_export"});
    a.rebuild();b.rebuild();
    c.loadFile("scripts/lde/reconciliation/review-ledger-prototype.sql",db);
    c.loadFile("scripts/lde/reconciliation/canonical-review.sql",db);
    c.loadFile("scripts/lde/reconciliation/canonical-projection-rehearsal.sql",db);
    const rec=(o,artist,track="Synthetic Song")=>q("select distinct recording_id from lde.source_tracks where owner_id="+lit(o)+
      " and artist_raw="+lit(artist)+" and track_raw="+lit(track));
    const from=rec(A,"Synthetic Alias"),to=rec(A,"Synthetic Main");
    const remaster=rec(A,"Synthetic Main","Synthetic Song - Remastered");
    const conflict=rec(A,"Synthetic Conflict"),foreign=rec(B,"Synthetic Foreign");
    assert.ok([from,to,remaster,conflict,foreign].every(x=>/^[1-9][0-9]*$/.test(x)));
    assert.notEqual(from,to);
    const hash=(f=from,d=to)=>q("select lde._identity_review_hash("+lit(A)+","+f+","+d+");");
    const h=hash();
    assert.match(h,/^[0-9a-f]{64}$/);
    assert.equal(hash(from,remaster),"");
    assert.equal(hash(from,conflict),"");
    assert.equal(hash(from,foreign),"");
    const snap=()=>bindVaultSnapshot(q(vaultSnapshotSql(A),true),A);
    const summary=(revision="0")=>q("select lde._canonical_review_summary("+lit(A)+","+lit(snap().fingerprint)+",0,"+revision+");",true);
    const base=summary();
    const analytics=(revision="0")=>q("select lde._canonical_projection_rehearsal("+lit(A)+","+lit(snap().fingerprint)+",0,"+revision+",'UTC');",true);
    const baseAnalytics=analytics();
    assert.equal(base.plays,4);
    assert.equal(base.recordings,4);
    const approve=(revision,event,f,d,evidence,confirmation="REVIEW RECORDING IDENTITY")=>
      "select lde._identity_review_append("+[lit(A),revision,lit(event),"'approve'",f,d,lit(evidence),"null",lit(confirmation)].join(",")+");";
    const revoke=(revision,event,approval)=>
      "select lde._identity_review_append("+[lit(A),revision,lit(event),"'revoke'","null","null","null",lit(approval),"'REVIEW RECORDING IDENTITY'"].join(",")+");";
    assert.match(err(approve("0","bad",from,to,"0".repeat(64))),/lde_identity_stale_or_conflicting_evidence/);
    assert.match(err(approve("0","bad",from,foreign,h)),/lde_identity_stale_or_conflicting_evidence/);
    assert.match(err(approve("0","bad",from,to,h,"")),/lde_identity_bad_event/);
    const event=q(approve("0","approve-alias",from,to,h),true);
    const changed=summary(event.revision);
    assert.equal(changed.plays,base.plays);
    assert.equal(changed.evidence,base.evidence);
    assert.equal(changed.recordings,3);
    assert.notEqual(changed.digest,base.digest);
    const changedAnalytics=analytics(event.revision);
    assert.equal(changedAnalytics.totals.plays,baseAnalytics.totals.plays);
    assert.equal(changedAnalytics.totals.artists,baseAnalytics.totals.artists-1);
    assert.equal(changedAnalytics.totals.tracks,baseAnalytics.totals.tracks-1);
    assert.equal(changedAnalytics.weekly_plays,changedAnalytics.wrapped_plays);
    assert.notEqual(changedAnalytics.projection_hash,baseAnalytics.projection_hash);
    assert.match(err(approve("0","stale",from,to,h)),/lde_identity_revision_conflict/);
    assert.match(err(approve(event.revision,"cycle",to,from,hash(to,from))),/lde_identity_occupied/);
    assert.deepEqual(summary(event.revision),changed);
    const artistCounts=q("select jsonb_object_agg(k,n) from (select ar.norm_key k,count(*) n "+
      "from lde._canonical_review_rows("+lit(A)+","+lit(snap().fingerprint)+",0,"+event.revision+") x "+
      "join lde.recordings r on r.id=x.recording_id join lde.artists ar on ar.id=r.artist_id "+
      "where x.qualification in ('qualified','source_asserted') and x.flags & 34=0 group by ar.norm_key) z;",true);
    assert.deepEqual(artistCounts,{"synthetic main":3,"synthetic conflict":1});
    // Two actual observations mapped to one recording still count as two
    // plays: identity decisions alone never deduplicate listening events.
    // New play of exactly the same raw source track does not change identity
    // evidence; the canonical mapping survives a fresh m0 build.
    a.importAll([lf("repeat","Synthetic Alias","Synthetic Song",{
      ts:"2024-03-02T12:00:00Z",uri:fromRow.uri})],{source:"lastfm_export"});
    a.rebuild();
    assert.equal(hash(),h);
    assert.equal(summary(event.revision).plays,5);
    assert.equal(summary(event.revision).recordings,3);
    // A changed source-track set invalidates the decision even when strict
    // normalized keys stay the same.
    a.importAll([lf("new-track","Synthetic Alias","Synthetic Song",{
      ts:"2024-03-03T12:00:00Z",album:"Different Synthetic Album",uri:fromRow.uri})],{source:"lastfm_export"});
    a.rebuild();
    assert.notEqual(hash(),h);
    assert.match(err("select lde._canonical_review_summary("+lit(A)+","+lit(snap().fingerprint)+",0,"+event.revision+");"),/lde_canonical_stale_identity/);
    const undone=q(revoke(event.revision,"undo","approve-alias"),true);
    const restored=summary(undone.revision);
    assert.equal(restored.plays,6);
    assert.equal(restored.recordings,4);
    assert.equal(q("select count(*) from lde.identity_review_events"),"2");
    for(const role of ["anon","authenticated","service_role"]){
      assert.equal(q("select has_table_privilege("+lit(role)+",'lde.identity_review_events','select')"),"f");
      assert.equal(q("select has_function_privilege("+lit(role)+",'lde._canonical_review_rows(uuid,text,bigint,bigint)','execute')"),"f");
      assert.equal(q("select has_function_privilege("+lit(role)+",'lde._identity_review_append(uuid,bigint,text,text,bigint,bigint,text,text,text)','execute')"),"f");
    }
    const beforeDeleteB=b.summary();
    for(let i=0;i<20;i++){
      if(a.call("lde_delete_all",lit("DELETE ALL LISTENING HISTORY")).done)break;
    }
    assert.equal(q("select count(*) from lde.identity_review_events where owner_id="+lit(A)),"0");
    assert.equal(q("select count(*) from lde.observations where owner_id="+lit(A)),"0");
    assert.deepEqual(b.summary().active_build,beforeDeleteB.active_build);
    q("drop function lde._canonical_projection_rehearsal(uuid,text,bigint,bigint,text);");
    c.loadFile("scripts/lde/reconciliation/canonical-review-rollback.sql",db);
    c.loadFile("scripts/lde/reconciliation/review-ledger-prototype-rollback.sql",db);
    assert.equal(q("select to_regclass('lde.identity_review_events') is null"),"t");
  });
