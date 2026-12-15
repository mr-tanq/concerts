// LDE.3b — Last.fm JSON export parser, streaming splitter, capacity estimate
// and the local CLI. SYNTHETIC fixtures only (scripts/lde/fixtures/lastfm-synthetic.mjs).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, createWriteStream, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  parseLastfmExport, createJsonArraySplitter, normalizeScrobble, storableText, PARSER_VERSION, SOURCE, MAX_TEXT,
} from "../../../js/lde/lastfm-export-parser.js";
import { estimateImportCapacity } from "../../../js/lde/capacity-estimate.js";
import { importParsed, isTransient } from "../../../js/lde/import-client.js";
import { main, parseFile } from "../lastfm-import.mjs";
import { generateExport, scrobble, nowPlaying, fakeMbid, USER, ARTISTS } from "../fixtures/lastfm-synthetic.mjs";

const REPO = path.resolve(new URL(".", import.meta.url).pathname, "../../..");
const CLI = path.join(REPO, "scripts/lde/lastfm-import.mjs");
const NOW = Date.parse("2026-12-10T12:00:00Z");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const parse = (pages, opts = {}) => parseLastfmExport([{ text: JSON.stringify(pages) }], { now: NOW, ...opts });
const tmp = () => mkdtempSync(path.join(tmpdir(), "lde-lastfm-"));

// ---------------------------------------------------------------------
// Splitter
// ---------------------------------------------------------------------
test("splitter: top-level elements across every possible chunk boundary, strings with brackets and escapes", () => {
  const value = [{ a: "x]}{[\"\\", b: [1, { c: "日本 🎧" }] }, [2, 3], { d: "\\\"}" }];
  const text = `﻿ \n${JSON.stringify(value, null, 1)}\n `;
  const bytes = new TextEncoder().encode(text);
  for (let cut = 1; cut < bytes.length; cut++) {
    const got = [];
    const s = createJsonArraySplitter((t) => got.push(JSON.parse(t)));
    s.push(bytes.subarray(0, cut)); s.push(bytes.subarray(cut));
    assert.deepEqual(s.end(), { elements: 3, root: "array" });
    assert.deepEqual(got, value, `cut at ${cut}`);
  }
});

test("splitter: a root object is delivered whole; malformed input is refused by code", () => {
  const got = [];
  const s = createJsonArraySplitter((t) => got.push(JSON.parse(t)));
  s.push(new TextEncoder().encode(JSON.stringify({ recenttracks: { track: [] } })));
  assert.equal(s.end().root, "object");
  assert.equal(got.length, 1);
  const err = (text) => { try { const x = createJsonArraySplitter(() => {}); x.push(new TextEncoder().encode(text)); x.end(); return null; } catch (e) { return e.code; } };
  assert.equal(err("[{\"a\":1}"), "truncated_json");
  assert.equal(err("[1,2]"), "unsupported_element");
  assert.equal(err("\"x\""), "unsupported_root");
  assert.equal(err("[{}] x"), "trailing_data");
  assert.equal(err("   "), "empty");
  const bad = createJsonArraySplitter(() => {});
  assert.throws(() => { bad.push(Uint8Array.from([0x5b, 0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])); }, { code: "invalid_utf8" });
});

// ---------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------
test("a scrobble: start-basis second-precision time, no duration, exact Unicode names, MusicBrainz ids preserved", () => {
  const uts = 1_227_873_600; // 2008-11-28T12:00:00Z
  const item = scrobble(1, uts);
  const r = normalizeScrobble(item, { now: NOW });
  assert.deepEqual(Object.keys(r.row).sort(), ["album", "artist", "content", "ms_played", "track", "ts", "ts_basis", "uri"]);
  assert.equal(r.row.ts, "2008-11-28T12:00:00.000Z");
  assert.equal(r.row.ts_basis, "start");
  assert.equal(r.row.ms_played, null, "Last.fm states no duration: never invented");
  assert.equal(r.row.artist, item.artist["#text"]);
  assert.equal(r.row.track, item.name);
  assert.equal(r.row.album, item.album["#text"] || null);
  const parts = [["track", item.mbid], ["artist", item.artist.mbid], ["album", item.album.mbid]].filter(([, v]) => v);
  assert.ok(parts.length >= 2);
  assert.equal(r.row.uri, `mbid:${parts.map(([k, v]) => `${k}=${v}`).join(";")}`);
  const all = normalizeScrobble(scrobble(7, uts, { over: { album: { mbid: fakeMbid("al"), "#text": "Al" } } }), { now: NOW });
  assert.match(all.row.uri, /^mbid:track=[0-9a-f-]{36};artist=[0-9a-f-]{36};album=[0-9a-f-]{36}$/);
  assert.ok(all.row.uri.length <= 200, "fits the vault's uri column");
  // Exact strings: no trimming, no normalisation, no case change.
  for (const name of ["  Spaced  Out ", "Áccent", "Å", "合成", "🎧 Emoji", "MiXeD cAsE", "R‏ight-to-left א"]) {
    const x = normalizeScrobble(scrobble(2, uts, { over: { name } }), { now: NOW });
    assert.equal(x.row.track, name);
    assert.equal(x.row.content, "music");
  }
});

test("now-playing entries are never imported; undated or out-of-range entries are reported by code", () => {
  assert.deepEqual(normalizeScrobble(nowPlaying(1), { now: NOW }), { nowPlaying: true, dated: false });
  const undated = scrobble(1, 0); delete undated.date;
  assert.deepEqual(normalizeScrobble(undated, { now: NOW }), { invalid: "missing_date" });
  assert.deepEqual(normalizeScrobble(scrobble(1, 0, { over: { date: { uts: "abc" } } }), { now: NOW }), { invalid: "bad_date" });
  assert.deepEqual(normalizeScrobble(scrobble(1, 86_400), { now: NOW }), { invalid: "date_out_of_range" });
  assert.deepEqual(normalizeScrobble(scrobble(1, Math.floor(NOW / 1000) + 3 * 86_400), { now: NOW }), { invalid: "date_out_of_range" });
  assert.deepEqual(normalizeScrobble("x", { now: NOW }), { invalid: "not_an_object" });
});

test("missing names are kept as unknown content; missing ids stay absent; malformed ids are not stored", () => {
  const notes = {};
  const r = normalizeScrobble(scrobble(4, 1_500_000_000, { over: { name: "", mbid: "not-a-uuid", album: { mbid: "", "#text": "" } } }), { now: NOW, notes });
  assert.equal(r.row.content, "unknown");
  assert.equal(r.row.track, null);
  assert.equal(r.row.album, null);
  assert.doesNotMatch(r.row.uri || "", /not-a-uuid|track=/);
  assert.equal(notes.mbid_invalid, 1);
  const ws = normalizeScrobble(scrobble(5, 1_500_000_000, { over: { name: "   " } }), { now: NOW });
  assert.equal(ws.row.track, "   ", "kept as written");
  assert.equal(ws.row.content, "unknown", "but not counted as an identified track");
});

test("only what PostgreSQL cannot store is repaired, and counted", () => {
  const notes = {};
  assert.equal(storableText("a\u0000b", notes), "ab");
  assert.equal(storableText("x\uD800y", notes), "x�y");
  assert.equal(storableText("ok 🎧", notes), "ok 🎧", "a valid pair is untouched");
  const long = "🎧".repeat(MAX_TEXT + 5);
  const cut = storableText(long, notes);
  assert.equal(Array.from(cut).length, MAX_TEXT, "cut at a character boundary, never inside a pair");
  assert.ok(cut.isWellFormed ? cut.isWellFormed() : true);
  assert.equal(storableText("x".repeat(MAX_TEXT), notes).length, MAX_TEXT, "exactly the limit is untouched");
  assert.deepEqual(notes, { nul_removed: 1, unicode_repaired: 1, truncated: 1 });
});

// ---------------------------------------------------------------------
// Export-level behaviour
// ---------------------------------------------------------------------
test("a whole export: counts, now-playing excluded, duplicates kept and categorised, chunks bounded", async () => {
  const pages = generateExport({ count: 2_450, perPage: 200, boundaryDuplicates: [3, 7], sameSecond: [40], undated: 1 });
  const p = await parse(pages);
  const r = p.report;
  assert.equal(r.parserVersion, PARSER_VERSION);
  assert.equal(r.source, SOURCE);
  assert.equal(r.pages.total, 13);
  assert.equal(r.pages.declaredTotalPages, 13);
  assert.equal(r.entries.nowPlaying, 5);
  assert.equal(r.entries.invalid, 1);
  assert.deepEqual(r.entries.invalidReasons, { missing_date: 1 });
  assert.equal(r.entries.dated, 2_450 + 2, "every scrobble plus the two page-boundary repeats");
  assert.equal(r.records.uploaded, r.entries.dated, "nothing dated is discarded");
  assert.equal(r.duplicates.identicalExtraRecords, 2);
  assert.equal(r.duplicates.pageBoundaryIdentical, 2);
  assert.equal(r.duplicates.sameSecondOtherTrack, 1);
  assert.ok(r.duplicates.expectedDuplicateSuspects >= 2);
  assert.match(r.duplicates.policy, /kept/);
  assert.equal(r.durations.stated, 0);
  assert.equal(r.durations.missing, r.records.uploaded);
  assert.deepEqual(r.warnings, ["invalid_entries"]);
  // Keys: unique, 128-bit hex; identical records get distinct keys.
  assert.equal(new Set(p.rows.map((x) => x.key)).size, p.rows.length);
  for (const x of p.rows) assert.match(x.key, /^[0-9a-f]{32}$/);
  // Chunks: <= 1,000 rows, the server-verifiable hash, sorted by time.
  assert.deepEqual(p.chunks.map((c) => c.rows.length), [1000, 1000, 452]);
  for (const c of p.chunks) assert.equal(c.hash, sha(c.rows.map((x) => x.key).join("")));
  assert.ok(p.rows.every((x, i) => i === 0 || p.rows[i - 1].ts <= x.ts));
  assert.equal(r.range.to, "2026-12-10T08:00:00.000Z");
});

test("the account's user name, URLs, images and loved state never leave the parser", async () => {
  const p = await parse(generateExport({ count: 300, extended: true }));
  const blob = JSON.stringify({ rows: p.rows, report: p.report, manifest: p.manifest });
  for (const s of [USER, "example.invalid", "extralarge", "loved", "streamable"]) assert.ok(!blob.includes(s), s);
  assert.deepEqual(p.manifest.files.map((f) => f.name), ["lastfm-export-1.json"], "file names are generic (a name may contain the user name)");
  assert.deepEqual(p.manifest.options, { includePrivate: false, keepCountry: false });
  // The report carries counts only: no artist, track or album name.
  const report = JSON.stringify(p.report);
  for (const a of ARTISTS) assert.ok(!report.includes(a), a);
});

test("keys do not depend on page size or order, the exporter's artist form, images, URLs or loved state", async () => {
  const a = await parse(generateExport({ count: 900, perPage: 200 }));
  const b = await parse(generateExport({ count: 900, perPage: 50, extended: true, nowPlayingEvery: 1 }));
  assert.deepEqual(b.rows.map((x) => x.key), a.rows.map((x) => x.key));
  assert.deepEqual(b.rows, a.rows);
  const reversed = await parse([...generateExport({ count: 900, perPage: 200 })].reverse());
  assert.deepEqual(reversed.rows.map((x) => x.key), a.rows.map((x) => x.key));
  // A different file is a different batch, even with the same scrobbles.
  assert.notEqual(b.manifestHash, a.manifestHash);
  assert.equal((await parse(generateExport({ count: 900, perPage: 200 }))).manifestHash, a.manifestHash, "the same file, the same batch");
});

test("a later export overlapping an earlier one re-uses every earlier key", async () => {
  // The later export starts 300 scrobbles later (newer plays on top).
  const older = await parse(generateExport({ count: 1000, first: 300 }));
  const newer = await parse(generateExport({ count: 1300, first: 0 }));
  const newKeys = new Set(newer.rows.map((x) => x.key));
  assert.ok(older.rows.every((x) => newKeys.has(x.key)));
  assert.equal(newer.rows.length - older.rows.length, 300);
});

test("page checks: missing, duplicated and invalid pages are warnings", async () => {
  const pages = generateExport({ count: 1000, perPage: 100 });
  const holes = pages.filter((_, i) => i !== 4);
  holes.push(structuredClone(pages[2]));
  const text = JSON.stringify(holes).replace(/\]$/, ",{\"track\":[]},[1]]");
  const bad = await parseLastfmExport([{ text: text.replace(",[1]]", "]") }], { now: NOW });
  assert.deepEqual(bad.report.warnings.sort(), ["duplicate_pages", "missing_pages"]);
  assert.equal(bad.report.pages.missingNumbers, 1);
  assert.equal(bad.report.pages.duplicateNumbers, 1);
  assert.equal(bad.report.pages.empty, 1);
  assert.equal(bad.report.duplicates.identicalExtraRecords, 100, "a repeated page is kept and visible, not hidden");
  const unknown = await parse([{ track: [{ ...scrobble(1, 1_600_000_000), extra_field: "x" }], "@attr": { page: "1", totalPages: "1" } }]);
  assert.deepEqual(unknown.report.unknownFields, { extra_field: 1 });
  assert.ok(!JSON.stringify(unknown.report).includes("\"x\""));
});

test("API shapes: a wrapped page, a single-object track, a root object", async () => {
  const one = scrobble(3, 1_600_000_000);
  const a = await parse([{ recenttracks: { track: one, "@attr": { page: "1", totalPages: "1", total: "1" } } }]);
  const b = await parseLastfmExport([{ text: JSON.stringify({ recenttracks: { track: [one], "@attr": { page: "1", totalPages: "1" } } }) }], { now: NOW });
  assert.equal(a.rows.length, 1);
  assert.deepEqual(b.rows, a.rows);
});

// ---------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------
test("capacity estimate: errs high, and gives a verdict only with the current size", () => {
  const e = estimateImportCapacity({ observations: 144_557, sourceTracks: 60_000, recordings: 50_000, artists: 9_000, uriBytes: 4_000_000 });
  assert.equal(e.verdict, "unknown_current_size");
  assert.ok(e.addedMb.served > 90 && e.addedMb.served < 140, String(e.addedMb.served));
  assert.ok(e.peakExtraMb > 40 && e.peakExtraMb < 60, String(e.peakExtraMb));
  const ok = estimateImportCapacity({ observations: 144_557, sourceTracks: 60_000, recordings: 50_000, artists: 9_000, currentMb: 20 });
  assert.equal(ok.verdict, "ok");
  assert.ok(ok.peakMb < 300);
  assert.equal(estimateImportCapacity({ observations: 144_557, sourceTracks: 60_000, recordings: 50_000, artists: 9_000, currentMb: 200 }).verdict, "warn");
  assert.equal(estimateImportCapacity({ observations: 144_557, sourceTracks: 60_000, recordings: 50_000, artists: 9_000, currentMb: 250 }).verdict, "stop");
  // Measured LDE.1b figure for 144k Last.fm + 180k Spotify: the coefficients must not under-estimate it.
  const bench = estimateImportCapacity({ observations: 324_235, sourceTracks: 85_779, recordings: 53_548, artists: 8_969, margin: 0, currentMb: 8.8 });
  assert.ok(bench.servedMb >= 183, `served ${bench.servedMb} vs measured 183 (lde schema, one build) + projection`);
});

// ---------------------------------------------------------------------
// Import client: bounded runs and retries
// ---------------------------------------------------------------------
function fakeVault({ failures = {} } = {}) {
  const chunks = new Map();
  const calls = [];
  let committed = false;
  return {
    calls, chunks,
    async call(fn, args) {
      calls.push(fn);
      if (failures[fn] > 0) { failures[fn]--; throw Object.assign(new Error("net"), { code: "" }); }
      if (fn === "lde_capacity_status") return { status: "ok", database_mb: 20 };
      if (fn === "lde_import_begin") return { batch_id: 1, status: committed ? "committed" : "staging", resumed: chunks.size > 0, options: args.p_options };
      if (fn === "lde_import_status") return { missing_chunks: [...Array(args.p_batch ? 3 : 0).keys()].filter((n) => !chunks.has(n)) };
      if (fn === "lde_import_put_chunk") { chunks.set(args.p_chunk_no, args.p_rows.length); return { inserted: args.p_rows.length, existing: 0 }; }
      if (fn === "lde_import_commit") { committed = true; return { status: "committed", rows_inserted: 0, rows_existing: 0 }; }
      throw new Error(`unexpected ${fn}`);
    },
  };
}

test("import client: bounded runs resume; transient failures are retried, refusals are not", async () => {
  const p = await parse(generateExport({ count: 2_500 }));
  const v = fakeVault();
  const first = await importParsed(p, v, { source: SOURCE, maxChunks: 2, declaredComplete: true });
  assert.deepEqual([first.status, first.sent, first.remaining], ["staging", 2, 1]);
  assert.equal(v.calls.includes("lde_import_commit"), false, "never commits a partial batch");
  const second = await importParsed(p, v, { source: SOURCE, maxChunks: 2 });
  assert.deepEqual([second.status, second.sent], ["committed", 1]);
  // Options: declared completeness travels with the batch.
  const beginArgs = [];
  await importParsed(p, { call: async (fn, args) => { if (fn === "lde_import_begin") { beginArgs.push(args); return { batch_id: 9, status: "committed" }; } return { status: "ok" }; } },
    { source: SOURCE, declaredComplete: true });
  assert.deepEqual(beginArgs[0].p_options, { include_private: false, keep_country: false, declared_complete: true });
  assert.equal(beginArgs[0].p_source, "lastfm_export");
  // Retries: two network failures on a chunk are absorbed with retries = 4.
  const flaky = fakeVault({ failures: { lde_import_put_chunk: 2 } });
  const slept = [];
  const r = await importParsed(p, flaky, { source: SOURCE, retries: 4, sleep: async (ms) => slept.push(ms) });
  assert.equal(r.status, "committed");
  assert.deepEqual(slept, [1000, 2000]);
  assert.equal(isTransient({ code: "lde_capacity_stop" }), false);
  assert.equal(isTransient({ code: "http_401" }), false);
  assert.equal(isTransient({ code: "http_503" }), true);
  assert.equal(isTransient(new TypeError("fetch failed")), true);
});

// ---------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------
function writeExport(dir, pages, name = `${USER}.json`) {
  const f = path.join(dir, name);
  writeFileSync(f, JSON.stringify(pages));
  return f;
}
const sink = () => { let s = ""; return { write: (x) => { s += x; return true; }, get text() { return s; } }; };
async function runMain(args, opts = {}) {
  const out = sink(), err = sink();
  try { const r = await main(args, { stdout: out, stderr: err, now: NOW, ...opts }); return { r, out: out.text, err: err.text }; }
  catch (e) { return { error: e.message, out: out.text, err: err.text }; }
}

test("CLI dry run: offline, counts only, the same result as the in-memory parser", async () => {
  const dir = tmp();
  const pages = generateExport({ count: 1_200, boundaryDuplicates: [2] });
  const f = writeExport(dir, pages);
  const fetchImpl = () => { throw new Error("network used during a dry run"); };
  const { r, out, err } = await runMain([f, "--report", path.join(dir, "report.json"), "--current-mb", "15"], { fetchImpl, env: {} });
  assert.equal(r.mode, "dry-run");
  assert.equal(r.network, "none");
  assert.equal(r.capacity.verdict, "ok");
  const mem = await parseLastfmExport([{ bytes: readFileSync(f) }], { now: NOW });
  assert.deepEqual(r.report, mem.report);
  for (const s of [USER, ...ARTISTS]) { assert.ok(!out.includes(s), s); assert.ok(!err.includes(s), s); }
  assert.match(err, /now playing \(excluded\): 2/);
  assert.equal(statSync(path.join(dir, "report.json")).mode & 0o777, 0o600);
  // The streamed manifest hash equals the in-memory one (same bytes, same batch).
  const streamed = await parseFile(f, { now: NOW });
  assert.equal(streamed.manifestHash, mem.manifestHash);
});

test("CLI refusals: repository paths, several exports, CI, no session, no backup date, warnings, capacity", async () => {
  const dir = tmp();
  const f = writeExport(dir, generateExport({ count: 300, undated: 1 }));
  const env = { LDE_SUPABASE_URL: "https://vault.example.invalid", LDE_SUPABASE_API_KEY: "sb_publishable_test", LDE_ACCESS_TOKEN: "owner.jwt.test" };
  const inRepo = path.join(REPO, "scripts/lde/fixtures/lastfm-synthetic.mjs");
  assert.match((await runMain([inRepo])).error, /git working tree/);
  assert.match((await runMain([f, "--report", path.join(REPO, "x.json")])).error, /git working tree/);
  assert.match((await runMain([f, f])).error, /exactly one/);
  assert.match((await runMain([f, "--upload"], { env: { ...env, CI: "true" } })).error, /CI/);
  assert.match((await runMain([f, "--upload"], { env: {} })).error, /owner session/);
  assert.match((await runMain([f, "--upload"], { env })).error, /backup-verified/);
  assert.match((await runMain([f, "--upload", "--backup-verified", "2026-12-01"], { env })).error, /backup-verified/);
  assert.match((await runMain([f, "--rebuild", "--upload"], { env })).error, /timezone/);
  const net = [];
  const fetchImpl = async (url) => { net.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok", database_mb: 340, stop_mb: 350, active_build_mb: 40 }) }; };
  assert.match((await runMain([f, "--upload", "--backup-verified", "2026-12-10"], { env, fetchImpl })).error, /warnings \(invalid_entries\)/);
  assert.equal(net.length, 0, "refused before any request");
  assert.match((await runMain([f, "--upload", "--backup-verified", "2026-12-09", "--accept-warnings"], { env, fetchImpl })).error, /capacity/);
  assert.deepEqual(net.map((u) => new URL(u).pathname), ["/rest/v1/rpc/lde_capacity_status"], "only the capacity check was made");
});

test("CLI as a process: dry run by default, exit code 2 with a message on refusal", () => {
  const dir = tmp();
  const f = writeExport(dir, generateExport({ count: 120 }));
  const ok = spawnSync(process.execPath, [CLI, f], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).mode, "dry-run");
  const no = spawnSync(process.execPath, [CLI, f, "--upload"], { encoding: "utf8", env: { PATH: process.env.PATH, CI: "true" } });
  assert.equal(no.status, 2);
  assert.match(no.stderr, /lastfm-import: refusing: uploads never run in CI/);
});

test("scale: a 145,000-scrobble export (about 110 MB) streams in bounded time", { timeout: 240_000 }, async () => {
  const dir = tmp();
  const f = path.join(dir, "big.json");
  // Written page by page, as the exporter does.
  const ws = createWriteStream(f);
  const count = 145_000, perPage = 200, pages = Math.ceil(count / perPage);
  const end = Math.floor(Date.parse("2026-12-10T08:00:00Z") / 1000);
  ws.write("[");
  for (let p = 0; p < pages; p++) {
    const track = [];
    if (p % 2 === 0) track.push(nowPlaying(p));
    for (let k = p * perPage; k < Math.min(count, (p + 1) * perPage); k++) track.push(scrobble(k, end - k * 3_900));
    ws.write((p ? "," : "") + JSON.stringify({ track, "@attr": { user: USER, page: String(p + 1), perPage: "200", totalPages: String(pages), total: String(count) } }));
  }
  ws.write("]");
  await new Promise((r) => ws.end(r));
  const t0 = performance.now();
  const parsed = await parseFile(f, { now: NOW });
  const ms = performance.now() - t0;
  assert.equal(parsed.report.records.uploaded, count);
  assert.equal(parsed.report.entries.nowPlaying, Math.ceil(pages / 2));
  assert.equal(parsed.chunks.length, 145);
  assert.equal(new Set(parsed.rows.map((x) => x.key)).size, count);
  assert.ok(parsed.report.range.from < "2009-03", parsed.report.range.from);
  process.stderr.write(`# lastfm scale: ${(statSync(f).size / 1048576).toFixed(1)} MB parsed in ${(ms / 1000).toFixed(1)} s\n`);
  assert.ok(ms < 120_000);
});

test("fixture ids are well formed", () => {
  assert.match(fakeMbid("x"), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
