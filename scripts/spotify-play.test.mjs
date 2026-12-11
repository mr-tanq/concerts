// Tap-to-play on Spotify: links point only at Spotify, and every song list
// in the app is wired to the shared helper. Synthetic names only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");

test("Spotify links: search for a song, a track page only for a clean id", async () => {
  const { spotifySearchURL, spotifyTrackURL } = await import("../js/spotify-play.js");
  assert.equal(spotifySearchURL("Paper Lanterns", "The Quiet Harbour"),
    "https://open.spotify.com/search/Paper%20Lanterns%20The%20Quiet%20Harbour");
  assert.equal(spotifySearchURL("Only A Song", ""), "https://open.spotify.com/search/Only%20A%20Song");
  assert.equal(spotifyTrackURL({ id: "4uLU6hMCjMI75M1A2tKUQC" }), "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC");
  for (const id of ["", "../evil", "abc", "x".repeat(60), null, 12345678901])
    assert.equal(spotifyTrackURL({ id }), "", String(id));
});

test("every song list plays through the shared helper", () => {
  const identity = read("js/identity.js");
  assert.doesNotMatch(identity, /playViaSpotify|api\.spotify\.com/, "identity uses the shared helper");
  assert.equal((identity.match(/makePlayable\(/g) || []).length, 3, "top songs, artist songs, recent");
  assert.match(read("js/app.js"), /makePlayable\(el\(`<li\$\{hide[^`]*`\), song, result\.artist\)/);
  assert.match(read("js/warmup-setlists.js"), /makePlayable\(li,li\.dataset\.song,artist\)/);
});

test("Wrapped offers Play on Spotify only for a story's own song, through the injected function", () => {
  const w = read("js/listening-data/wrapped.js");
  assert.match(w, /typeof playSong === "function" \? `<button type="button" class="wr-icon wr-play" data-wr="play" hidden/);
  assert.match(w, /playBtn\.hidden = !q;/);
  assert.match(w, /playSong\(q\.track, q\.artist\)/);
  assert.doesNotMatch(w, /spotify\.com/);
});

test("the bridge hands playSong to Wrapped", () => {
  assert.match(read("js/listening-data/app-bridge.js"), /mountWrappedView\(root, \{[^}]*songFor, playSong,/);
});

test("Recently played rows play through the injected playSong", () => {
  const h = read("js/listening-data/listening-history.js");
  assert.match(h, /playSong = null/);
  assert.match(h, /playSong\(r\.dataset\.playTrack, r\.dataset\.playArtist\)/);
  assert.doesNotMatch(h, /spotify\.com/);
  assert.match(read("js/listening-data/app-bridge.js"), /mountHistoryView\(root, \{ el, esc, artworkFor, coverFor, playSong,/);
  assert.match(read("js/app.js"), /mountListeningHistory\(selfHistoryRoot, \{ el, esc, artworkFor: localHistoryArtwork, coverFor, playSong \}\)/);
});
