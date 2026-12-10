import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildHistoryArtwork, publicArtworkCandidates } from "./cache-history-artwork.mjs";

const cover = "https://lastfm-img.freetls.fastly.net/i/u/300x300/abc.png";
const photo = "https://cdn-images.dzcdn.net/images/artist/abc/1000x1000-000000-80-0-0.jpg";
const identity = {
  topAlbums: [{ artist: "Sigur Rós", name: "Ágætis byrjun", image: cover }],
  recentTracks: [{ artist: "Sigur Rós", name: "Unused track", playedAt: "Unused timestamp" }],
  artistCounts: { overall: { "sigur ros": 20, unexpected: 100 } },
};
const artists = { "sigur ros": { image: photo }, unexpected: { image: "https://third-party.invalid/artist.jpg" } };

test("artwork candidates use published release and artist metadata with a bounded priority list", () => {
  const { albums, artists: selected } = publicArtworkCandidates(identity, artists);
  assert.deepEqual(Object.keys(albums), ["sigur ros"]);
  assert.equal(albums["sigur ros"]["agætis byrjun"], cover);
  assert.deepEqual(Object.keys(selected), ["sigur ros"]);
  assert.match(selected["sigur ros"], /250x250/);
  const names = Object.fromEntries(Array.from({ length: 270 }, (_, i) => [`artist ${i}`, i + 1]));
  const candidates = Object.fromEntries(Object.keys(names).map((name) => [name, { image: photo }]));
  const result = publicArtworkCandidates({ artistCounts: { overall: names } }, candidates);
  assert.equal(Object.keys(result.artists).length, 256);
  assert.equal(Object.keys(result.artists)[0], "artist 269");
});

test("generation deduplicates image bytes, reuses prior downloads, and excludes play details", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "history-artwork-"));
  try {
    await mkdir(path.join(root, "data"));
    await writeFile(path.join(root, "data/identity.json"), JSON.stringify(identity));
    await writeFile(path.join(root, "data/artist-images.json"), JSON.stringify({ artists }));
    let downloads = 0;
    const load = async () => { downloads++; return Buffer.from("same synthetic bytes"); };
    assert.deepEqual(await buildHistoryArtwork(root, load), { attempted: 2, uniqueThumbnails: 1, covers: 1, artists: 1 });
    assert.equal(downloads, 2);
    await buildHistoryArtwork(root, load);
    assert.equal(downloads, 2);
    const raw = await readFile(path.join(root, "data/history-artwork.json"), "utf8");
    assert.doesNotMatch(raw, /https:|Unused track|Unused timestamp/);
    assert.equal((await readdir(path.join(root, "assets/history-artwork"))).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("checked-in artwork paths are content-addressed WebP files within the pack budget", async () => {
  const catalog = JSON.parse(await readFile(new URL("../data/history-artwork.json", import.meta.url), "utf8"));
  assert.ok(Object.keys(catalog.artists).length > 100 && Object.keys(catalog.artists).length <= 256);
  assert.ok(Object.keys(catalog.albums).length > 0);
  const files = new Set([...Object.values(catalog.artists), ...Object.values(catalog.albums).flatMap(Object.values)]);
  const folder = new URL("../assets/history-artwork/", import.meta.url);
  assert.deepEqual(new Set(await readdir(folder)), files);
  let total = 0;
  for (const name of files) {
    assert.match(name, /^[a-f0-9]{32}\.webp$/);
    const bytes = await readFile(new URL(name, folder));
    assert.equal(bytes.subarray(8, 12).toString(), "WEBP");
    assert.equal(name, `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.webp`);
    assert.ok(bytes.length <= 12 * 1024);
    total += bytes.length;
  }
  assert.ok(total < 1024 * 1024);
});
