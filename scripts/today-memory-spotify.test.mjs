// Today › Memories: a quiet Spotify button that turns the remembered night's
// setlist into a private playlist. Synthetic data, mocked Spotify API.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { memorySongs } = await import("../js/ink/today.js");
const { createSetlistPlaylist } = await import("../js/warmup-spotify-playlist.js");

test("memory songs: the night's own setlists, in running order, each song once per artist", () => {
  const songs = memorySongs([
    { artist: "Headliner", matchType: "exact", sets: [{ name: "Set", songs: ["Opening", " Second  Song ", "opening"] }, { name: "Encore", songs: ["Last", "", null] }] },
    { artist: "Support", matchType: "unverified", sets: [{ songs: ["Opening", "Theirs"] }] },
  ]);
  assert.deepEqual(songs, [
    { name: "Opening", artist: "Headliner" }, { name: "Second Song", artist: "Headliner" }, { name: "Last", artist: "Headliner" },
    { name: "Opening", artist: "Support" }, { name: "Theirs", artist: "Support" },
  ]);
});

test("memory songs: a likely setlist from another show is never used", () => {
  for (const matchType of ["similar-show", "tour-reference"]) {
    assert.deepEqual(memorySongs([{ artist: "Band", matchType, sets: [{ songs: ["Not your night"] }] }]), []);
  }
  assert.deepEqual(memorySongs(null), []);
  assert.deepEqual(memorySongs([{ sets: [{ songs: ["No artist"] }] }, { artist: "Band", sets: "nope" }]), []);
});

test("a night with several artists searches every song under its own artist", async () => {
  store.set("lm_spotify_tokens", JSON.stringify({ accessToken: "synthetic", refreshToken: "synthetic", expiresAt: Date.now() + 3600000 }));
  const searches = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url.includes("/v1/search")) {
      searches.push(decodeURIComponent(new URL(url).searchParams.get("q")));
      return new Response(JSON.stringify({ tracks: { items: [{ uri: "spotify:track:" + searches.length }] } }));
    }
    if (url.endsWith("/v1/me/playlists")) {
      assert.equal(JSON.parse(opts.body).public, false, "always a private playlist");
      return new Response(JSON.stringify({ id: "pl1", external_urls: { spotify: "https://open.spotify.com/playlist/pl1" } }), { status: 201 });
    }
    return new Response("{}", { status: 201 });
  };
  const r = await createSetlistPlaylist([{ name: "Opening", artist: "Headliner" }, { name: "Theirs", artist: "Support" }], "Headliner", fetchImpl, { name: "Festival – Park · 1 Jul 2019" });
  assert.deepEqual(searches, ["track:Opening artist:Headliner", "track:Theirs artist:Support"]);
  assert.equal(r.added, 2);
  // Plain names keep searching under the given artist, as before.
  searches.length = 0;
  await createSetlistPlaylist(["Opening"], "Headliner", fetchImpl);
  assert.deepEqual(searches, ["track:Opening artist:Headliner"]);
  store.clear();
});

test("the button appears only on the memory, only with songs, and asks the app for the playlist", () => {
  const today = readFileSync(new URL("../js/ink/today.js", import.meta.url), "utf8");
  const fn = today.slice(today.indexOf("function memoryItem("), today.indexOf("function archiveItem("));
  assert.match(fn, /if \(!songs\.length\) return s;/);
  assert.match(fn, /ctx\.nightPlaylist\(songs, c\)/);
  assert.match(fn, /aria-label="Spotify playlist of this night's setlist/);
  assert.match(today, /memories\.append\(memoryItem\(doc, m\.fromArchive, ctx\)\)/);
  assert.doesNotMatch(today.slice(today.indexOf("function echoItem(")), /nightPlaylist/, "the Echo stays as it is");
});

test("the app names the playlist after the night and keeps the Classic archive untouched", () => {
  const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("nightPlaylist: async"), app.indexOf("write: {", app.indexOf("nightPlaylist: async")));
  assert.match(fn, /c\.festivalName \|\| displayPlannedArtist\(c\.artist, c\)/);
  assert.match(fn, /createSetlistPlaylist\(songs, c\.artist, fetch/);
  const classic = app.slice(app.indexOf("function anniversaryLine("), app.indexOf("function renderExplore("));
  assert.doesNotMatch(classic, /playlist|spotify/i);
});
