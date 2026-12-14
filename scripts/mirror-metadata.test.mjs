import test from "node:test";
import assert from "node:assert/strict";
import { mirrorMetadata } from "../js/mirror-metadata.js";
import { miniLabel } from "../js/ink/mini-player.js";
const yt = (track, artist="", extra={}) => ({ source:"youtube_android", track, artist, ...extra });

test("Greek official video title supplies missing display/lookup artist and song", () => {
  const state=yt("Γιάννης Αγγελάκας & οι 100°C - Ακόμα Περπατάω - Official Music Video");
  const raw={...state};
  assert.deepEqual(mirrorMetadata(state), {artist:"Γιάννης Αγγελάκας & οι 100°C",primaryArtist:"Γιάννης Αγγελάκας & οι 100°C",track:"Ακόμα Περπατάω"});
  assert.deepEqual(state,raw);
  assert.equal(miniLabel(state).title,"Ακόμα Περπατάω");
  assert.equal(miniLabel(state).detail,"Γιάννης Αγγελάκας & οι 100°C");
});
test("channel variants and terminal bracketed or bare video labels",()=>{
  assert.equal(mirrorMetadata(yt("MONO - Ashes in the Snow [HD]","Mono - Topic")).track,"Ashes in the Snow");
  assert.equal(mirrorMetadata(yt("Oath - Official Video","MONOVEVO")).artist,"MONO");
  assert.equal(mirrorMetadata(yt("Ashes in the Snow (Official Music Video)","MONO")).track,"Ashes in the Snow");
});
test("do not invent artists from ambiguous generic video or multi-dash titles",()=>{
  for (const track of ["Interview - Part Two","Band - Song - Version - Official Music Video"]) {
    assert.equal(mirrorMetadata(yt(track)).track,track);
    assert.equal(mirrorMetadata(yt(track)).artist,"");
  }
  assert.equal(mirrorMetadata(yt("Band - Song - Official Video","Other channel")).artist,"Other channel");
  assert.equal(mirrorMetadata(yt("Music Video Games","Band")).track,"Music Video Games");
});
test("YouTube Music can use simple artist-title structure; Spotify remains unchanged",()=>{
  assert.equal(mirrorMetadata(yt("Band — Song","",{source:"youtube_music_android"})).track,"Song");
  const spotify={source:"spotify",artist:"A, B",primaryArtist:"A",track:"Song - Official Video"};
  assert.deepEqual(mirrorMetadata(spotify),{artist:"A, B",primaryArtist:"A",track:"Song - Official Video"});
});
