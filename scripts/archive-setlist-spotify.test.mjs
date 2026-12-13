// Archive setlists → Spotify playlist. Synthetic data, mocked Spotify API.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { setlistTrackNames, createSetlistPlaylist } = await import("../js/warmup-spotify-playlist.js");

test("a played setlist keeps its running order across sets and encores, each song once", () => {
  const sets = [{ name: "Set 1", songs: ["Opening", " Second  Song ", "opening"] }, { name: "Encore", songs: ["Last One", "", null] }];
  assert.deepEqual(setlistTrackNames(sets), ["Opening", "Second Song", "Last One"]);
  assert.deepEqual(setlistTrackNames(null), []);
  assert.deepEqual(setlistTrackNames([{ songs: "nope" }]), []);
});

test("the playlist is private and named after the concert", async () => {
  store.set("lm_spotify_tokens", JSON.stringify({ accessToken: "synthetic", refreshToken: "synthetic", expiresAt: Date.now() + 3600000 }));
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.includes("/v1/search")) return new Response(JSON.stringify({ tracks: { items: [{ uri: "spotify:track:" + calls.length }] } }));
    if (url.endsWith("/v1/me/playlists")) return new Response(JSON.stringify({ id: "pl1", external_urls: { spotify: "https://open.spotify.com/playlist/pl1" } }), { status: 201 });
    return new Response("{}", { status: 201 });
  };
  const r = await createSetlistPlaylist(["Opening", "Last One"], "Synthetic Band", fetchImpl,
    { name: "Synthetic Band – Hall, Utrecht · 01 Dec 2026", description: "Setlist of Synthetic Band at Hall, Utrecht, 01 Dec 2026." });
  assert.equal(r.added, 2);
  const created = JSON.parse(calls.find((c) => c.url.endsWith("/v1/me/playlists")).opts.body);
  assert.deepEqual(created, { name: "Synthetic Band – Hall, Utrecht · 01 Dec 2026", description: "Setlist of Synthetic Band at Hall, Utrecht, 01 Dec 2026.", public: false });
  // The warm-up keeps its own default name.
  calls.length = 0;
  await createSetlistPlaylist(["Opening"], "Synthetic Band", fetchImpl);
  assert.equal(JSON.parse(calls.find((c) => c.url.endsWith("/v1/me/playlists")).opts.body).name, "Synthetic Band – probable setlist");
  store.clear();
});

test("every shown setlist in a concert sheet gets the Spotify playlist button", () => {
  const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("function renderSetlist("), app.indexOf("const SPOTIFY_MARK"));
  assert.match(fn, /setlistTrackNames\(result\.sets\)/);
  assert.match(fn, /createSetlistPlaylist\(names, result\.artist, fetch, \{/);
  assert.match(fn, /class="plain-act warmup-spotify setlist-spotify"/);
});
