import test from "node:test";
import assert from "node:assert/strict";
import { spotifyPreflight } from "./spotify-preflight.mjs";
import { parseExport } from "../../../js/lde/spotify-extended-parser.js";

const record = (overrides = {}) => ({
  ts: "2023-01-01T12:00:00Z", ms_played: 180000,
  master_metadata_track_name: "Synthetic Track",
  master_metadata_album_artist_name: "Synthetic Artist",
  master_metadata_album_album_name: "Synthetic Album",
  spotify_track_uri: "spotify:track:synthetic",
  ip_addr: "203.0.113.1", incognito_mode: false, ...overrides,
});
const parse = (rows) => parseExport([{ name: "Streaming_History_Audio_2023_0.json", data: rows }]);
test("preflight reports only aggregates, preserves repeated plays and excludes private rows", async () => {
  const p = await parse([record(), record({ ts: "2023-01-01T12:03:00Z" }),
    record({ ts: "2023-01-01T12:06:00Z", incognito_mode: true }),
    record({ ts: "2023-01-01T12:09:00Z", ms_played: null })]);
  const out = spotifyPreflight(p, { currentMb: 100, existingListens: 10000 });
  assert.equal(out.counts.observations, 3);
  assert.equal(out.counts.sourceTracks, 1);
  assert.equal(out.music, 3);
  assert.equal(out.measuredMusicRows, 2);
  assert.equal(out.measuredMusicMs, 360000);
  assert.equal(out.readiness, "not_validated");
  assert.equal(out.capacity.verdict, "ok");
  assert.doesNotMatch(JSON.stringify(out), /Synthetic (Track|Artist|Album)|spotify:track:synthetic|203\.0\.113\.1/);
});
test("preflight does not give a capacity verdict without both baseline inputs", async () => {
  const p = await parse([record()]);
  for (const o of [{}, { currentMb: 100 }, { existingListens: 1 }])
    assert.equal(spotifyPreflight(p, o).capacity.verdict, "unknown_current_size");
  assert.throws(() => spotifyPreflight(p, { currentMb: Infinity }));
  assert.throws(() => spotifyPreflight(p, { existingListens: -1 }));
});
test("preflight exposes invalid input and a capacity refusal", async () => {
  const p = await parse([record(), record({ ts: "bad" })]);
  const previous = spotifyPreflight(p, { currentMb: 349, existingListens: 10000 });
  assert.equal(previous.capacity.verdict, "warn");
  const out = spotifyPreflight(p, { currentMb: 399, existingListens: 10000 });
  assert.ok(out.warnings.includes("invalid_records"));
  assert.equal(out.capacity.verdict, "stop");
  assert.equal(out.readiness, "not_validated");
});
