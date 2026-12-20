import test from "node:test";
import assert from "node:assert/strict";
import { closeToYou, topArtists } from "../js/ink/discover.js";
import * as related from "../js/ink/related.js";
import { artistKeys } from "../js/ink/artist-identity.js";

const now = Date.parse("2026-12-20T00:00:00Z");
const fresh = "2026-12-19T00:00:00Z";
const mb = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (seed, seedId, edges, source = "deezer", fetchedAt = fresh) => ({
  seed, seedId: source === "deezer" ? String(seedId) : mb(seedId), source, state: "ok", fetchedAt,
  edges: edges.map(([artist, id]) => ({ artist, source, sourceArtistId: source === "deezer" ? String(id) : mb(id) }))
});
const artist = (name, plays) => ({ name, weeks: { "2026-12-06": plays } });

function oldClose(ts, entries, { seeds = 25, fewPlays = 20, limit = 12 } = {}) {
  const top = topArtists(ts, seeds);
  const keys = new Set(top.flatMap(a => artistKeys(a.name)));
  const out = new Map();
  for (const seed of top) for (const r of related.relatedFor(seed.name, entries, ts, { limit: 100, now })) {
    if (r.plays >= fewPlays || artistKeys(r.name).some(k => keys.has(k))) continue;
    const value = out.get(r.key) || { key: r.key, name: r.name, plays: r.plays, via: [] };
    value.via.push(seed.name);
    out.set(r.key, value);
  }
  return [...out.values()].sort((a, b) => b.via.length - a.via.length || b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, limit);
}

test("Close to you validates each similarity entry only once for 25 seeds", () => {
  const ts = { artists: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`seed ${i}`, artist(`Seed ${i}`, 100 - i)])) };
  let reads = 0;
  const entries = Array.from({ length: 500 }, (_, i) => {
    const e = row(`Seed ${i}`, i + 1, [["Shared target", 999]]);
    Object.defineProperty(e, "fetchedAt", { get() { reads++; return fresh; }, enumerable: true });
    return e;
  });
  const result = closeToYou(ts, entries, { now });
  assert.equal(result.length, 1);
  assert.equal(result[0].via.length, 25);
  assert.equal(reads, 500);
});

test("batched related rows preserve per-seed ranking, aliases, evidence and freshness", () => {
  const ts = { artists: {
    "chilly gonzales": artist("Chilly Gonzales", 100), gonzales: artist("Gonzales", 2),
    mono: artist("MONO", 85), "the national": artist("The National", 75),
    national: artist("National", 3), pelican: artist("Pelican", 12), envy: artist("Envy", 4)
  } };
  const entries = [
    row("Gonzales", 1, [["Chilly Gonzales", 2], ["Múm", 3], ["Pelican", 4], ["Envy", 5]]),
    row("CHILLY GONZALES", 1, [["Mum", 2], ["Envy", 3]], "listenbrainz"),
    row("Móno", 6, [["MONO", 7], ["Envy", 8], ["Pelican", 9], ["The National", 10]]),
    row("Mono", 6, [["Envy", 8], ["New", 9]], "listenbrainz"),
    row("The National", 11, [["National", 12], ["Envy", 13]]),
    row("National", 12, [["Unrelated", 14]]),
    row("Mono", 6, [["Expired", 15]], "deezer", "2026-11-20T00:00:00Z"),
    row("Mono", 6, [["Future", 16]], "deezer", "2026-12-21T00:00:00Z"),
    row("Mono", "bad", [["Invalid", 17]]),
    row("Mono", 6, [["Conflicting A", 18], ["Conflicting B", 18]]),
    row("Mono", 6, [["Invalid edge", "bad"]]),
    row("Móno", 6, [["Another valid entry", 19]]),
    null,
  ];
  const names = ["Gonzales", "Chilly Gonzales", "Mono", "Móno", "National", "The National", "Unknown", "", "Mono"];
  for (const limit of [0, 1, 100]) {
    const opts = { now, limit };
    const batch = related.relatedForMany(names, entries, ts, opts);
    for (const name of names) assert.deepEqual(batch.get(name), related.relatedFor(name, entries, ts, opts), name);
    const single = related.relatedForMany(["Mono"], entries, ts, opts);
    assert.deepEqual(single.get("Mono"), batch.get("Mono"));
  }
  const rich = related.relatedForMany(names, entries, ts, { now, limit: 100 });
  assert.deepEqual(rich.get("Gonzales").map(r => r.name), ["Envy", "Múm", "Pelican"]);
  assert.ok(rich.get("Gonzales")[0].reason.includes("Deezer and ListenBrainz"));
  assert.deepEqual(rich.get("National").map(r => r.name), ["Unrelated"]);
  assert.ok(rich.get("The National").some(r => r.name === "National"));
  assert.ok(rich.get("Mono").some(r => r.name === "Another valid entry"));
  assert.deepEqual(related.relatedForMany([], entries, ts, { now }), new Map());
  assert.deepEqual(related.relatedForMany(["Mono", ""], null, ts, { now }), new Map([["Mono", []], ["", []]]));
  for (const opts of [{ seeds: 3 }, { seeds: 7, limit: 2 }, { seeds: 7, fewPlays: 4, limit: 100 }]) {
    assert.deepEqual(closeToYou(ts, entries, { ...opts, now }), oldClose(ts, entries, opts));
  }
});
