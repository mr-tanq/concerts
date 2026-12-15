// LDE.2a — Spotify Extended Streaming History parser. SYNTHETIC fixtures only.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseExport, normalizeRecord, normalizeTs, platformClass, PARSER_VERSION } from "../../../js/lde/spotify-extended-parser.js";

const REPO = path.resolve(new URL(".", import.meta.url).pathname, "../../..");
const IP = "203.0.113.77";            // TEST-NET-3, never a real address
const UA = "SyntheticAgent/1.0 (test)";
const USER = "synthetic_user_42";

/** A synthetic extended-history record with every documented field. */
function rec(i, over = {}) {
  return {
    ts: new Date(Date.parse("2023-05-01T08:00:00Z") + i * 240_000).toISOString().replace(".000Z", "Z"),
    username: USER, platform: "Android OS 13 API 33 (Synthetic, Phone)", ms_played: 200_000 + i,
    conn_country: "NL", ip_addr_decrypted: IP, user_agent_decrypted: UA,
    master_metadata_track_name: `Synthetic Track ${i % 9}`, master_metadata_album_artist_name: `Synthetic Artist ${i % 4}`,
    master_metadata_album_album_name: "Synthetic Album", spotify_track_uri: `spotify:track:SYN${String(i % 9).padStart(19, "0")}`,
    episode_name: null, episode_show_name: null, spotify_episode_uri: null,
    reason_start: "trackdone", reason_end: "trackdone", shuffle: false, skipped: null,
    offline: false, offline_timestamp: 1682928000, incognito_mode: false, ...over,
  };
}
const file = (name, records) => ({ name, text: JSON.stringify(records) });

test("minimisation: no IP, user agent, username, raw platform or country leave the parser", async () => {
  const { rows } = await parseExport([file("Streaming_History_Audio_2023_0.json", Array.from({ length: 50 }, (_, i) => rec(i)))]);
  const blob = JSON.stringify(rows);
  for (const secret of [IP, UA, USER, "Android OS 13", '"NL"']) assert.ok(!blob.includes(secret), secret);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ["album", "artist", "content", "country", "key", "ms_played", "offline",
      "offline_ts_raw", "platform", "private_session", "reason_end", "reason_start", "shuffle", "skipped", "track", "ts", "ts_basis", "uri"].sort());
    assert.equal(r.country, null);
    assert.equal(r.platform, 1);
  }
  const kept = await parseExport([file("Streaming_History_Audio_2023_0.json", [rec(1)])], { keepCountry: true });
  assert.equal(kept.rows[0].country, "NL", "country only with explicit opt-in");
});

test("timestamp semantics, missing values and offline indicators are preserved", async () => {
  const records = [
    rec(1, { offline: true, offline_timestamp: 1682900000123 }),
    rec(2, { ms_played: undefined, skipped: true, shuffle: null }),
    rec(3, { offline: null, offline_timestamp: null }),
  ];
  delete records[1].ms_played;
  const { rows } = await parseExport([file("Streaming_History_Audio_2023_0.json", records)]);
  const [a, b, c] = rows;
  assert.equal(a.ts_basis, "end", "Spotify ts is the END of the stream");
  assert.equal(a.ts, "2023-05-01T08:04:00.000Z");
  assert.equal(a.offline, true);
  assert.equal(a.offline_ts_raw, 1682900000123, "offline_timestamp kept verbatim");
  assert.equal(b.ms_played, null, "missing ms_played stays missing");
  assert.equal(b.skipped, true);
  assert.equal(b.shuffle, null);
  assert.equal(c.offline, null);
  assert.equal(c.offline_ts_raw, null);
  assert.ok(!("start_est" in a), "the parser never invents a start time");
});

test("private sessions are excluded by default and included only on opt-in, with stable keys", async () => {
  const records = Array.from({ length: 10 }, (_, i) => rec(i, { incognito_mode: i % 3 === 0 }));
  const def = await parseExport([file("Streaming_History_Audio_2023_0.json", records)]);
  assert.equal(def.rows.length, 6);
  assert.equal(def.report.records.privateExcluded, 4);
  assert.ok(def.rows.every((r) => r.private_session === false));
  const opt = await parseExport([file("Streaming_History_Audio_2023_0.json", records)], { includePrivate: true });
  assert.equal(opt.rows.length, 10);
  assert.equal(opt.rows.filter((r) => r.private_session).length, 4);
  const defKeys = new Set(def.rows.map((r) => r.key));
  assert.ok(opt.rows.filter((r) => !r.private_session).every((r) => defKeys.has(r.key)), "opt-in does not re-key other rows");
  assert.notEqual(opt.manifestHash, def.manifestHash, "different options are a different batch");
});

test("content classification: music, podcast, audiobook, video, unknown", async () => {
  const records = [
    rec(1),
    rec(2, { master_metadata_track_name: null, master_metadata_album_artist_name: null, master_metadata_album_album_name: null,
      spotify_track_uri: null, episode_name: "Synthetic Episode", episode_show_name: "Synthetic Show", spotify_episode_uri: "spotify:episode:SYN" }),
    rec(3, { master_metadata_track_name: null, master_metadata_album_artist_name: null, spotify_track_uri: null,
      audiobook_title: "Synthetic Book", audiobook_chapter_title: "Chapter 1", audiobook_chapter_uri: "spotify:chapter:SYN" }),
    rec(4, { master_metadata_track_name: null, master_metadata_album_artist_name: null, master_metadata_album_album_name: null, spotify_track_uri: null }),
    rec(5, { master_metadata_album_artist_name: null }), // name missing -> cannot identify -> unknown, kept
  ];
  const audio = await parseExport([file("Streaming_History_Audio_2023_0.json", records),
    file("Streaming_History_Video_2023.json", [rec(9, { master_metadata_track_name: null, master_metadata_album_artist_name: null, spotify_track_uri: null,
      episode_name: "Synthetic Video Ep", episode_show_name: "Synthetic Show", spotify_episode_uri: "spotify:episode:SYNV" })])]);
  assert.deepEqual(audio.report.content, { music: 1, podcast: 2, audiobook: 1, unknown: 2 });
  const pod = audio.rows.find((r) => r.content === "podcast");
  assert.deepEqual([pod.artist, pod.track, pod.album], ["Synthetic Show", "Synthetic Episode", null]);
});

test("malformed records are rejected with reason codes, never values", async () => {
  const bad = [
    null, 42, "text", [1, 2],
    rec(1, { ts: undefined }), rec(2, { ts: "yesterday" }), rec(3, { ts: "2024-02-30T10:00:00Z" }),
    rec(4, { ts: "2003-01-01T00:00:00Z" }), rec(5, { ts: "2999-01-01T00:00:00Z" }),
    rec(6, { ms_played: -5 }), rec(7, { ms_played: "a lot" }), rec(8, { ms_played: 1e12 }),
    rec(9, { reason_end: "some-new-reason" }), rec(10, { offline_timestamp: "not-a-number" }),
  ];
  delete bad[4].ts;
  const out = await parseExport([file("Streaming_History_Audio_2023_0.json", bad)]);
  assert.equal(out.report.records.total, 14);
  assert.equal(out.report.records.invalid, 12);
  assert.deepEqual(out.report.records.invalidReasons, {
    not_an_object: 4, missing_ts: 1, bad_ts: 2, ts_out_of_range: 2, bad_ms_played: 3,
  });
  assert.equal(out.rows.length, 2);
  assert.deepEqual(out.report.notes, { unmapped_reason: 1, bad_offline_timestamp: 1 });
  const unmapped = out.rows.find((r) => r.reason_end === 0);
  assert.ok(unmapped, "unknown reason strings map to code 0, not dropped");
  assert.ok(!JSON.stringify(out.report).includes("some-new-reason") && !JSON.stringify(out.report).includes("yesterday"));
});

test("unknown fields are reported by name only", async () => {
  const out = await parseExport([file("Streaming_History_Audio_2023_0.json",
    [rec(1, { brand_new_field: "SECRET-VALUE-123" }), rec(2, { brand_new_field: "x", another: 1 })])]);
  assert.deepEqual(out.report.unknownFields, { brand_new_field: 2, another: 1 });
  assert.ok(!JSON.stringify(out).includes("SECRET-VALUE-123"), "values of unknown fields never reach rows or report");
  assert.equal(out.report.droppedFieldsPresent.ip_addr_decrypted, 2);
});

test("repeated identical plays stay distinct; keys are deterministic and order-independent", async () => {
  const same = rec(1);
  const records = [rec(0), same, { ...same }, { ...same }, rec(2)];
  const one = await parseExport([file("Streaming_History_Audio_2023_0.json", records)]);
  assert.equal(one.rows.length, 5);
  assert.equal(new Set(one.rows.map((r) => r.key)).size, 5, "three identical rows -> three keys");
  assert.equal(one.report.identicalRecordGroups, 1);
  const reversed = await parseExport([file("Streaming_History_Audio_2023_0.json", [...records].reverse())]);
  assert.deepEqual(reversed.rows.map((r) => r.key).sort(), one.rows.map((r) => r.key).sort());
  // split across two files in either order -> the same keys
  const split = await parseExport([file("Streaming_History_Audio_2023_1.json", records.slice(2)), file("Streaming_History_Audio_2023_0.json", records.slice(0, 2))]);
  assert.deepEqual(split.rows.map((r) => r.key).sort(), one.rows.map((r) => r.key).sort());
  assert.ok(one.rows.every((r) => /^[0-9a-f]{32}$/.test(r.key)));
});

test("duplicate files are ignored; overlapping files are reported, never silently merged", async () => {
  const records = Array.from({ length: 20 }, (_, i) => rec(i));
  const out = await parseExport([file("Streaming_History_Audio_2023_0.json", records), file("copy/Streaming_History_Audio_2023_0.json", records)]);
  assert.equal(out.report.files.duplicate, 1);
  assert.equal(out.rows.length, 20);
  // same records in two DIFFERENT files (e.g. two exports mixed): kept, reported
  const mixed = await parseExport([file("Streaming_History_Audio_2023_0.json", records), file("Streaming_History_Audio_2023_9.json", [...records.slice(0, 5), rec(99)])]);
  assert.equal(mixed.rows.length, 26);
  assert.equal(mixed.report.crossFileIdenticalRecords, 10);
});

test("unsupported and invalid files are reported, not parsed", async () => {
  const out = await parseExport([
    { name: "StreamingHistory_music_0.json", text: JSON.stringify([{ endTime: "2023-01-01 10:00", artistName: "a", trackName: "b", msPlayed: 1 }]) },
    { name: "Streaming_History_Audio_2023_0.json", text: "{ not json" },
    { name: "Userdata.json", text: JSON.stringify({ username: USER }) },
    { name: "Streaming_History_Audio_2023_1.json", text: "[]" },
  ]);
  assert.deepEqual(out.report.files, { accepted: 1, duplicate: 0, unsupported: 2, invalidJson: 1, empty: 1,
    unsupportedReasons: { account_data_streaming_history: 1, not_an_array: 1 } });
  assert.equal(out.rows.length, 0);
});

test("chunks: at most 1,000 rows, hash = sha256(keys), stable manifest", async () => {
  const records = Array.from({ length: 2345 }, (_, i) => rec(i));
  const a = await parseExport([file("Streaming_History_Audio_2023_0.json", records)]);
  assert.deepEqual(a.chunks.map((c) => c.rows.length), [1000, 1000, 345]);
  const { createHash } = await import("node:crypto");
  for (const c of a.chunks) assert.equal(c.hash, createHash("sha256").update(c.rows.map((r) => r.key).join("")).digest("hex"));
  const b = await parseExport([file("Streaming_History_Audio_2023_0.json", records)]);
  assert.equal(b.manifestHash, a.manifestHash);
  assert.equal(a.manifest.parser, PARSER_VERSION);
  assert.ok(!JSON.stringify(a.report).match(/Synthetic (Track|Artist)/), "report carries counts only");
});

test("large dataset: 200,000 records parse in bounded time", async () => {
  const records = Array.from({ length: 200_000 }, (_, i) => rec(i, { incognito_mode: i % 997 === 0 }));
  const t0 = Date.now();
  const out = await parseExport([file("Streaming_History_Audio_2018-2023_0.json", records)]);
  const seconds = (Date.now() - t0) / 1000;
  assert.equal(out.report.records.valid, 200_000);
  assert.equal(out.rows.length, 200_000 - Math.ceil(200_000 / 997));
  assert.equal(out.chunks.length, Math.ceil(out.rows.length / 1000));
  assert.equal(new Set(out.rows.map((r) => r.key)).size, out.rows.length);
  assert.ok(seconds < 60, `took ${seconds}s`);
});

test("helpers: strict ISO timestamps, platform classes", () => {
  assert.equal(normalizeTs("2023-05-01T08:00:00Z"), "2023-05-01T08:00:00.000Z");
  assert.equal(normalizeTs("2023-05-01 08:00:00"), null);
  assert.equal(normalizeTs("2023-02-29T08:00:00Z"), null);
  assert.deepEqual(["iOS 16.1 (iPhone14,2)", "Windows 10 (10.0.19045; x64)", "web_player osx 13 chrome", "Partner sonos_speaker", "", null, "toaster"].map(platformClass),
    [2, 3, 4, 5, null, null, 0]);
  assert.equal(normalizeRecord(rec(1)).row.reason_start, 1);
});

test("CLI: dry run by default, counts only, refuses repository paths and CI uploads", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lde-spotify-"));
  writeFileSync(path.join(dir, "Streaming_History_Audio_2023_0.json"), JSON.stringify(Array.from({ length: 30 }, (_, i) => rec(i))));
  const cli = (args, env = {}) => spawnSync(process.execPath, [path.join(REPO, "scripts/lde/spotify-import.mjs"), ...args],
    { encoding: "utf8", env: { ...process.env, CI: "", ...env } });
  const dry = cli([dir]);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.mode, "dry-run");
  assert.equal(out.report.records.uploaded, 30);
  assert.ok(!("range" in out.report));
  assert.ok(!("unknownFields" in out.report));
  assert.notEqual(cli([dir,"--rebuild"]).status,0);
  assert.equal(out.preflight.readiness, "not_validated");
  assert.equal(out.preflight.capacity.verdict, "unknown_current_size");
  const blocked = cli([dir, "--upload"], { LDE_SUPABASE_URL: "https://example.invalid", LDE_SUPABASE_API_KEY: "synthetic", LDE_ACCESS_TOKEN: "synthetic" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /not yet validated/);
  assert.doesNotMatch(blocked.stderr, /fetch failed/);
  assert.ok(!/Synthetic|203\.0\.113|SyntheticAgent/.test(dry.stdout));
  const inRepo = cli([dir, "--report", path.join(REPO, "data", "r.json")]);
  assert.notEqual(inRepo.status, 0);
  assert.match(inRepo.stderr, /inside a git working tree/);
  const ci = cli([dir, "--upload"], { CI: "true" });
  assert.notEqual(ci.status, 0);
  assert.match(ci.stderr, /never run in CI/);
  const noToken = cli([dir, "--upload"]);
  assert.match(noToken.stderr, /owner session/);
  const report = path.join(dir, "report.json");
  assert.equal(cli([dir, "--report", report]).status, 0);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).report.records.valid, 30);
});

test("mixed media follows metadata and has identical keys after anonymisation",async()=>{
  const mixed=[rec(1),rec(2,{episode_name:"Episode",episode_show_name:"Show"}),
    rec(3,{audiobook_title:"Book"}),rec(4,{master_metadata_track_name:null})];
  const keys=[];
  const video=await parseExport([file("Streaming_History_Video_SENSITIVE.json",mixed)],
    {onVideoMusicKey:k=>keys.push(k)});
  const audio=await parseExport([file("part-0.json",mixed)]);
  assert.deepEqual(video.rows,audio.rows);
  assert.equal(video.manifestHash,audio.manifestHash);
  assert.deepEqual(keys,[video.rows[0].key]);
  assert.deepEqual(video.report.content,{music:1,podcast:1,audiobook:1,unknown:1});
  assert.doesNotMatch(JSON.stringify(video),/SENSITIVE/);
});
