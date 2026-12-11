import test from "node:test";
import assert from "node:assert/strict";
import { identityReview,providerEvidence } from "./identity-review.mjs";
import { spotifyCalibration,packageReview,packageReviewSql } from "./package-review.mjs";
const O="00000000-0000-4000-8000-000000000001";
const B="00000000-0000-4000-8000-000000000002";
const mbid="12345678-1234-1234-1234-123456789abc";
const other="12345678-1234-1234-1234-123456789abd";
const uri="spotify:track:1234567890123456789012";
const track=(id,recordingId,over={})=>({id:String(id),recordingId:String(recordingId),
  ownerId:O,source:"companion",artistNorm:"artist",trackNorm:"song",providerUri:uri,...over});
test("provider IDs: validate Spotify and Last.fm MusicBrainz syntax, reject malformed metadata",()=>{
  assert.equal(providerEvidence(uri).spotify,uri.slice(14));
  assert.equal(providerEvidence("mbid:track="+mbid+";artist="+other).trackMbid,mbid);
  assert.equal(providerEvidence("mbid:track="+mbid+";track="+other).trackMbid,null);
  assert.equal(providerEvidence("mbid:track=bad").trackMbid,null);
  assert.equal(providerEvidence("spotify:episode:1234567890123456789012").spotify,null);
});
test("identity review is deterministic and preserves remasters, conflicts and ambiguous groups",()=>{
  const a=track(1,10),b=track(2,20,{source:"spotify_extended",artistNorm:"alias"});
  assert.equal(identityReview([a,b],O).candidates[0].category,"artist_review");
  const aliases=[{from:"alias",to:"artist"}];
  const r=identityReview([a,b],O,aliases);
  assert.equal(r.candidates[0].category,"proposed_identity");
  assert.deepEqual(identityReview([b,a],O,aliases),r);
  const c=track(3,30,{trackNorm:"song - remastered"});
  assert.equal(identityReview([a,c],O).candidates[0].category,"conflicting_identity");
  assert.ok(identityReview([a,b,track(3,30)],O,aliases).candidates.every(x=>x.category==="ambiguous"));
  assert.equal(identityReview([track(1,10,{providerUri:"mbid:track="+mbid}),
    track(2,20,{providerUri:"mbid:track="+other})],O).candidates[0].category,"conflicting_identity");
  assert.equal(identityReview([track(1,10,{providerUri:"mbid:track="+mbid}),
    track(2,10,{providerUri:"mbid:track="+other})],O).conflicts.length,1);
  assert.throws(()=>identityReview([a,track(2,20,{ownerId:B})],O),/lde_identity_invalid_track/);
  assert.throws(()=>identityReview([a,b],O,[...aliases,{from:"artist",to:"alias"}]),/lde_identity_alias_chain/);
});
const row=(id,source,startMs,over={})=>({id:String(id),ownerId:O,source,content:"music",
  recordingId:"10",startMs,durationMs:200000,committed:true,skipped:false,offline:false,
  privateSession:false,excluded:false,duplicateSuspect:false,
  qualification:source==="lastfm_export"?"source_asserted":"qualified",...over});
const snap=rows=>({ownerId:O,buildId:"1",buildFingerprint:"a".repeat(64),rows});
test("Spotify calibration is compare-only, detects ambiguity and never assumes offline data is online",()=>{
  const rows=[row(1,"spotify_extended",1000),row(2,"companion",0),row(3,"lastfm_export",0)];
  const r=spotifyCalibration(snap(rows),O);
  assert.equal(r.reports.companion.reciprocalUnique,1);
  assert.equal(r.reports.lastfm_export.reciprocalUniqueDeltaMsUpperBounds["1000"],1);
  assert.equal(r.calibrated,false);assert.equal(r.automaticApprovals,0);
  const ambiguous=spotifyCalibration(snap([...rows,row(4,"companion",3000,{excluded:true})]),O);
  assert.equal(ambiguous.reports.companion.ambiguousPairs,1);
  const offline=spotifyCalibration(snap([row(1,"spotify_extended",1000,{offline:null}),...rows.slice(1)]),O);
  assert.equal(offline.eligibleOnline,0);assert.equal(offline.reports.companion.candidatePairs,0);
});
test("combined report contains only aggregates and refuses untrusted owner input",()=>{
  const r=packageReview({snapshot:snap([row(1,"spotify_extended",1000)]),tracks:[track(1,10)]},O);
  assert.equal(r.mode,"compare-only");assert.equal(r.activation,false);
  assert.equal(r.identity.sourceTracks,1);
  assert.ok(!JSON.stringify(r).includes(uri));
  assert.ok(!JSON.stringify(r).includes(O));
  assert.throws(()=>packageReviewSql("' OR true --"),/lde_matcher_owner_required/);
});
