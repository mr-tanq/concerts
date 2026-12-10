// LDE.3b end to end on an isolated PostgreSQL cluster: synthetic Last.fm
// export -> parser -> import client (and the CLI over a PostgREST-shaped
// transport) -> vault -> build -> projection -> Wrapped. Companion
// observations already in the vault are preserved; interrupted and bounded
// imports resume to the identical state; re-imports add nothing; an
// overlapping later export adds only new scrobbles; duplicates are kept and
// flagged for review; automatic processing (LDE.6d) picks the import up.
// SYNTHETIC data only.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cluster, skipUnlessPostgres, lit } from "../db/pg-harness.mjs";
import { insertCompanion } from "../db/projection-helpers.mjs";
import { keyOf } from "../db/vault-helpers.mjs";
import { parseLastfmExport, SOURCE } from "../../../js/lde/lastfm-export-parser.js";
import { importParsed, rebuild } from "../../../js/lde/import-client.js";
import { buildWrapped } from "../../../js/listening-data/wrapped-model.js";
import { main, project } from "../lastfm-import.mjs";
import { psqlTransport } from "./psql-transport.mjs";
import { generateExport, scrobble } from "../fixtures/lastfm-synthetic.mjs";

const skip = skipUnlessPostgres();
const U1 = "00000000-0000-4000-8000-0000000003b1";
const U2 = "00000000-0000-4000-8000-0000000003b2";
const U3 = "00000000-0000-4000-8000-0000000003b3";
const TZ = "Europe/Amsterdam";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const END = Date.parse("2026-11-30T20:00:00Z");
const STEP = 6 * 3600;                          // a scrobble every 6 hours: about 25 months
const PHRASE = "ENABLE AUTOMATIC PROCESSING";

/** The first export: 3,000 scrobbles, a page-boundary repeat, two plays in one second, awkward text. */
function firstExport() {
  const pages = generateExport({ count: 3000, first: 200, end: END, stepS: STEP, boundaryDuplicates: [4], sameSecond: [40] });
  // Text PostgreSQL cannot store as is: a NUL and a lone surrogate (repaired and counted).
  pages[1].track[5] = scrobble(9001, Number(pages[1].track[5].date.uts), { over: { name: "Nul\u0000Track", album: { mbid: "", "#text": "Lone \uD800 Album" } } });
  return pages;
}
/** A later export of the same account: 200 newer scrobbles on top, same history below. */
function laterExport() {
  const pages = generateExport({ count: 3200, first: 0, end: END, stepS: STEP, sameSecond: [240] });
  const at = (gi) => { const p = Math.floor(gi / 200), k = gi % 200; return pages[p].track.filter((x) => !x["@attr"]?.nowplaying)[k]; };
  const n = at(405); // the item that matches pages[1].track[5] of the first export (i = 200 + 205)
  Object.assign(n, scrobble(9001, Number(n.date.uts), { over: { name: "Nul\u0000Track", album: { mbid: "", "#text": "Lone \uD800 Album" } } }));
  return pages;
}

const companionPlays = (prefix) => Array.from({ length: 30 }, (_, i) => ({
  key: keyOf(`${prefix}-${i}`), ts: new Date(Date.parse("2026-11-20T10:00:00Z") + i * 3_600_000).toISOString(), ms: 245_000 + i, // over four minutes: qualified without a stated duration
  artist: `Companion Artist ${i % 3}`, track: `Companion Track ${i % 7}`, album: null, off: 60, seq: i + 1,
}));

/** fetch() routed to the database as the signed-in owner, shaped like PostgREST. */
function postgrestOverPsql(c, db, sub) {
  const t = psqlTransport(c, db, sub);
  return async (url, init) => {
    const fn = /\/rest\/v1\/rpc\/(\w+)$/.exec(url)[1];
    assert.equal(init.headers.Authorization, "Bearer owner-token");
    try { const v = await t.call(fn, JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify(v) }; }
    catch (e) { return { ok: false, status: 400, text: async () => JSON.stringify({ message: e.code }) }; }
  };
}

test("LDE.3b Last.fm import end to end (synthetic)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("lfm3b");
  c.bootstrap(db);
  c.sql(`alter role postgres in database lfm3b set search_path = "$user", public, extensions;`);
  c.sql(`insert into auth.users(id) values (${lit(U1)}), (${lit(U2)}), (${lit(U3)});`, { db });
  const q = (sql) => c.sql(sql, { db, json: true });
  const as = (sub, sql) => c.as("authenticated", sql, { db, sub, json: true });

  const first = await parseLastfmExport([{ text: JSON.stringify(firstExport()) }], { now: NOW });
  const later = await parseLastfmExport([{ text: JSON.stringify(laterExport()) }], { now: NOW });
  assert.equal(first.rows.length, 3001, "3,000 scrobbles plus the page-boundary repeat");
  assert.deepEqual(first.report.notes, { nul_removed: 1, unicode_repaired: 1 });

  // Existing Companion observations, for U1 and the reference U2.
  for (const u of [U1, U2, U3]) insertCompanion(c, db, u, companionPlays("cmp"), "companion");
  const companionState = (u) => q(`select json_build_object('n', count(*), 'h', md5(string_agg(encode(record_key, 'hex') || ts_raw::text || ms_played::text, ',' order by record_key)))
    from lde.observations where owner_id = ${lit(u)} and source_kind = 'companion'`);
  const companionBefore = companionState(U1);
  assert.equal(companionBefore.n, 30);

  await t.test("the dry run (parse only) makes no database call", async () => {
    const tr = psqlTransport(c, db, U1);
    await parseLastfmExport([{ text: JSON.stringify(generateExport({ count: 50 })) }], { now: NOW });
    assert.equal(tr.calls.length, 0);
  });

  let reference;
  await t.test("uninterrupted import + build (reference owner)", async () => {
    const r = await importParsed(first, psqlTransport(c, db, U2), { source: SOURCE, declaredComplete: true });
    assert.deepEqual([r.status, r.inserted, r.existing], ["committed", 3001, 0]);
    reference = (await rebuild(psqlTransport(c, db, U2))).metrics;
    assert.equal(reference.listens, 3001 + 30, "every scrobble and every Companion play is a listen");
  });

  await t.test("interrupted, then bounded, then completed: identical to the uninterrupted import; Companion untouched", async () => {
    await assert.rejects(importParsed(first, psqlTransport(c, db, U1, { failAfterPuts: 1 }), { source: SOURCE, declaredComplete: true }), /simulated network failure/);
    const bounded = await importParsed(first, psqlTransport(c, db, U1), { source: SOURCE, declaredComplete: true, maxChunks: 1 });
    const n = first.chunks.length;
    assert.equal(n, 4);
    assert.deepEqual([bounded.status, bounded.sent, bounded.remaining], ["staging", 1, n - 2], "one chunk survived the interruption, one more now");
    const t3 = psqlTransport(c, db, U1);
    const done = await importParsed(first, t3, { source: SOURCE, declaredComplete: true });
    assert.deepEqual([done.status, done.sent], ["committed", n - 2], "only the missing chunks are sent");
    assert.equal(t3.calls.filter((f) => f === "lde_import_begin").length, 1);
    const built = (await rebuild(psqlTransport(c, db, U1))).metrics;
    assert.equal(built.listens_hash, reference.listens_hash);
    assert.deepEqual(companionState(U1), companionBefore, "Companion observations are exactly as before");
  });

  await t.test("stored as given: start-basis times, no duration, exact Unicode, MusicBrainz ids, declared coverage", () => {
    const s = q(`select json_build_object(
        'n', count(*), 'basis', json_agg(distinct x.ts_basis), 'ms', count(x.ms_played), 'start_is_ts', bool_and(x.start_est = x.ts_raw),
        'uncert', count(x.start_uncert_s), 'content', json_agg(distinct x.content))
      from lde.observations x where x.owner_id = ${lit(U1)} and x.source_kind = 'lastfm_export'`);
    assert.deepEqual(s, { n: 3001, basis: ["start"], ms: 0, start_is_ts: true, uncert: 0, content: ["music"] });
    const names = q(`select json_build_object('artists', json_agg(distinct artist_raw), 'tracks', json_agg(distinct track_raw), 'albums', json_agg(distinct album_raw),
        'mbid', count(*) filter (where provider_uri like 'mbid:%'), 'other_uri', count(*) filter (where provider_uri is not null and provider_uri not like 'mbid:%'))
      from lde.source_tracks where owner_id = ${lit(U1)} and source_kind = 'lastfm_export'`);
    const uniq = (k) => [...new Set(first.rows.map((r) => r[k]).filter((v) => v != null))].sort();
    assert.deepEqual([...names.artists].sort(), uniq("artist"), "artist names byte for byte");
    assert.deepEqual([...names.tracks].sort(), uniq("track"));
    assert.deepEqual([...names.albums.filter((v) => v != null)].sort(), uniq("album"));
    assert.ok(names.tracks.includes("NulTrack") && names.albums.includes("Lone � Album"));
    assert.ok(names.mbid > 0);
    assert.equal(names.other_uri, 0);
    const uris = new Set(first.rows.map((r) => r.uri).filter(Boolean));
    const stored = q(`select json_agg(distinct provider_uri) from lde.source_tracks where owner_id = ${lit(U1)} and provider_uri is not null`);
    assert.deepEqual(new Set(stored), uris, "every MusicBrainz id survives exactly");
    const cov = q(`select json_agg(json_build_object('c', completeness, 'b', basis)) from lde.coverage where owner_id = ${lit(U1)} and source_kind = 'lastfm_export'`);
    assert.deepEqual(cov, [{ c: "complete", b: "declared_by_owner" }]);
  });

  await t.test("duplicates are kept, counted and flagged for the owner; Last.fm plays are source-asserted", () => {
    const b = q(`select active_build_id from lde.owner_state where owner_id = ${lit(U1)}`);
    const r = q(`select json_build_object(
        'q', (select json_object_agg(qualification, n) from (select qualification, count(*) n from lde.listens l join lde.observations x on x.id = l.id
               where l.build_id = ${b} and x.source_kind = 'lastfm_export' group by 1) z),
        'suspects', (select count(*) from lde.review_items where build_id = ${b} and kind = 'duplicate_suspect'))`);
    assert.deepEqual(r.q, { source_asserted: 3001 });
    assert.equal(r.suspects, first.report.duplicates.expectedDuplicateSuspects);
    assert.ok(r.suspects >= 1, "the page-boundary repeat is a suspect, not dropped");
  });

  await t.test("re-importing the same export changes nothing", async () => {
    const r = await importParsed(await parseLastfmExport([{ text: JSON.stringify(firstExport()) }], { now: NOW }), psqlTransport(c, db, U1), { source: SOURCE });
    assert.equal(r.already, true);
    assert.equal(q(`select count(*) from lde.observations where owner_id = ${lit(U1)}`), 3031);
  });

  let laterBatch;
  await t.test("an overlapping later export adds only the newer scrobbles; rolling it back removes only those", async () => {
    const r = await importParsed(later, psqlTransport(c, db, U1), { source: SOURCE, declaredComplete: true });
    laterBatch = r.batch;
    assert.deepEqual([r.status, r.inserted, r.existing], ["committed", 200, 3000]);
    assert.equal(q(`select count(*) from lde.observations where owner_id = ${lit(U1)} and source_kind = 'lastfm_export'`), 3201);
    const tr = psqlTransport(c, db, U1);
    for (;;) { if ((await tr.call("lde_import_rollback", { p_batch: laterBatch, p_max_rows: 50 })).done) break; }
    assert.equal(q(`select count(*) from lde.observations where owner_id = ${lit(U1)} and source_kind = 'lastfm_export'`), 3001);
    assert.deepEqual(companionState(U1), companionBefore);
    await importParsed(later, psqlTransport(c, db, U1), { source: SOURCE, declaredComplete: true });
  });

  await t.test("projection and Wrapped: Last.fm years without invented time; Companion's measured time intact", async () => {
    const tr = psqlTransport(c, db, U1);
    await rebuild(tr);
    assert.equal((await project(tr, TZ)).done, true);
    const cov = as(U1, "select public.lde_coverage_report();");
    assert.ok(cov.sources.lastfm_export && cov.sources.companion);
    const w25 = as(U1, "select public.lde_wrapped(2025);").wrapped;
    assert.ok(w25.plays > 1000);
    assert.equal(w25.listening_ms_measured, 0, "Last.fm states no duration; none is invented");
    assert.deepEqual(Object.keys(w25.sources), ["lastfm_export"]);
    const deck = buildWrapped({ year: 2025, doc: w25, coverage: cov, years: [2024, 2025, 2026], today: "2026-12-10" });
    assert.equal(deck.framing.mode, "full", "declared complete and every month present");
    assert.ok(!deck.stories.some((s) => s.id === "time"), "no time story without measured time");
    const w26 = as(U1, "select public.lde_wrapped(2026);").wrapped;
    assert.deepEqual(Object.keys(w26.sources).sort(), ["companion", "lastfm_export"]);
    assert.ok(w26.listening_ms_measured > 0, "the Companion's measured time is kept");
    assert.ok(w26.months_with_multiple_sources.includes("2026-11"), "overlap is reported, not reconciled");
  });

  await t.test("the CLI over an owner session; automatic processing (LDE.6d) builds and projects by itself", async () => {
    as(U3, `select public.lde_auto_configure(p_enabled => true, p_timezone => ${lit(TZ)}, p_quiet_minutes => 0, p_min_interval_minutes => 0, p_confirm => ${lit(PHRASE)});`);
    const dir = mkdtempSync(path.join(tmpdir(), "lde-lfm-db-"));
    const f = path.join(dir, "export.json");
    writeFileSync(f, JSON.stringify(firstExport()));
    const sink = { write: () => true };
    const out = await main([f, "--upload", "--backup-verified", "2026-12-10", "--declare-complete", "--rebuild", "--timezone", TZ],
      { env: { LDE_SUPABASE_URL: "https://vault.example.invalid", LDE_SUPABASE_API_KEY: "k", LDE_ACCESS_TOKEN: "owner-token" },
        stdout: sink, stderr: sink, now: NOW, fetchImpl: postgrestOverPsql(c, db, U3) });
    assert.equal(out.upload.status, "committed");
    assert.match(out.next, /automatic processing is on/);
    assert.equal(out.build, undefined, "no manual build while automatic processing is on");
    for (let i = 0; i < 80; i++) {
      c.sql("call lde.auto_tick(60000);", { db });
      const s = q(`select json_build_object('phase', phase, 'due', lde._auto_due(${lit(U3)})) from lde.auto_state where owner_id = ${lit(U3)}`);
      if (s && s.phase === "idle" && !s.due) break;
    }
    const m = q(`select b.metrics from lde.owner_state s join lde.builds b on b.id = s.active_build_id where s.owner_id = ${lit(U3)}`);
    assert.equal(m.listens_hash, reference.listens_hash, "the automatic build equals the manual one");
    assert.equal(as(U3, "select public.lde_wrapped(2025);").available, true);
    assert.deepEqual(companionState(U3).n, 30);
  });
});

