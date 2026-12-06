// LDE.2a end to end: synthetic export -> parser -> import client -> isolated
// vault. Interrupted imports resume to the identical state, re-imports add
// nothing, overlapping exports add only new plays, and the dry run makes no
// calls. SYNTHETIC data only.

import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "../db/pg-harness.mjs";
import { parseExport } from "../../../js/lde/spotify-extended-parser.js";
import { importParsed, rebuild } from "../../../js/lde/import-client.js";
import { psqlTransport } from "./psql-transport.mjs";

const skip = skipUnlessPostgres();
const U1 = "00000000-0000-4000-8000-0000000002a1";
const U2 = "00000000-0000-4000-8000-0000000002a2";
const U3 = "00000000-0000-4000-8000-0000000002a3";

function exportFiles(n, offset = 0) {
  const recs = Array.from({ length: n }, (_, j) => {
    const i = j + offset;
    return {
      ts: new Date(Date.parse("2021-01-01T00:00:00Z") + i * 211_000).toISOString().replace(".000Z", "Z"),
      username: "synthetic_user", platform: i % 2 ? "iOS 15 (iPhone)" : "Windows 10", ms_played: (i * 7919) % 320_000,
      conn_country: "GR", ip_addr_decrypted: "198.51.100.9", user_agent_decrypted: "SyntheticUA",
      master_metadata_track_name: `Track ${i % 61}`, master_metadata_album_artist_name: `Artist ${i % 13}`,
      master_metadata_album_album_name: `Album ${i % 17}`, spotify_track_uri: `spotify:track:SYN${i % 61}`,
      reason_start: "clickrow", reason_end: i % 3 ? "trackdone" : "fwdbtn", shuffle: i % 5 === 0, skipped: i % 3 === 0 ? true : null,
      offline: i % 11 === 0, offline_timestamp: i % 11 === 0 ? 1609459200000 + i : null, incognito_mode: i % 50 === 0,
    };
  });
  // Spotify splits history over several files
  const files = [];
  for (let k = 0; k * 1500 < recs.length; k++)
    files.push({ name: `Streaming_History_Audio_2021_${k}.json`, text: JSON.stringify(recs.slice(k * 1500, (k + 1) * 1500)) });
  return files;
}

test("LDE.2a Spotify import end to end", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("imp");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(U1)}), (${lit(U2)}), (${lit(U3)});`, { db });

  const parsed = await parseExport(exportFiles(5200));
  assert.equal(parsed.chunks.length, 6);

  await t.test("dry run (parse only) makes no database calls", async () => {
    const tr = psqlTransport(c, db, U1);
    await parseExport(exportFiles(100));
    assert.equal(tr.calls.length, 0);
  });

  let reference;
  await t.test("uninterrupted import + build (reference user)", async () => {
    const r = await importParsed(parsed, psqlTransport(c, db, U2));
    assert.deepEqual([r.status, r.inserted, r.existing], ["committed", parsed.rows.length, 0]);
    reference = (await rebuild(psqlTransport(c, db, U2))).metrics;
    assert.equal(reference.listens + reference.non_music_observations, parsed.rows.length);
  });

  await t.test("interrupted import resumes and ends identical to the uninterrupted one", async () => {
    await assert.rejects(importParsed(parsed, psqlTransport(c, db, U1, { failAfterPuts: 3 })), /simulated network failure/);
    const status = c.as("authenticated", "select public.lde_import_list();", { db, sub: U1, json: true });
    assert.equal(status[0].status, "staging");
    const t2 = psqlTransport(c, db, U1);
    const resumed = await importParsed(parsed, t2);
    assert.equal(resumed.sent, 3, "only the missing chunks are sent");
    assert.equal(resumed.status, "committed");
    assert.equal(t2.calls.filter((f) => f === "lde_import_begin").length, 1);
    const built = (await rebuild(psqlTransport(c, db, U1))).metrics;
    assert.equal(built.listens_hash, reference.listens_hash);
  });

  await t.test("re-importing the same files changes nothing", async () => {
    const r = await importParsed(await parseExport(exportFiles(5200)), psqlTransport(c, db, U1));
    assert.equal(r.already, true);
    assert.equal((await rebuild(psqlTransport(c, db, U1))).noop, true);
  });

  await t.test("a later, overlapping export adds only the new plays", async () => {
    const later = await parseExport(exportFiles(6000)); // same history + 800 newer plays
    const r = await importParsed(later, psqlTransport(c, db, U1));
    assert.equal(r.inserted + r.existing, later.rows.length);
    assert.equal(r.existing, parsed.rows.length, "every earlier play is recognised by its key");
    const m = (await rebuild(psqlTransport(c, db, U1))).metrics;
    assert.equal(m.listens + m.non_music_observations, later.rows.length);
  });

  await t.test("stored observations are minimised and keep Spotify semantics", async () => {
    const page = c.as("authenticated", "select public.lde_export_page('observations', 0, 5000);", { db, sub: U1, json: true }).rows;
    const blob = JSON.stringify(page);
    for (const s of ["198.51.100.9", "SyntheticUA", "synthetic_user", "iOS 15", '"GR"']) assert.ok(!blob.includes(s), s);
    const off = page.find((o) => o.offline);
    assert.equal(off.ts_basis, "end");
    assert.ok(off.offline_ts_raw >= 1609459200000);
    assert.equal(off.start_uncert_s, undefined, "offline start uncertainty is unknown, not invented");
    const online = page.find((o) => !o.offline && o.ms_played > 0);
    assert.equal(Date.parse(online.ts) - Date.parse(online.start_est), online.ms_played);
    assert.equal(online.start_uncert_s, 2);
    assert.ok(page.every((o) => o.private_session === false), "private sessions excluded by default");
  });

  await t.test("private-session opt-in imports them as a separate, flagged, uncounted set", async () => {
    const withPrivate = await parseExport(exportFiles(5200), { includePrivate: true });
    const r = await importParsed(withPrivate, psqlTransport(c, db, U3));
    assert.equal(r.inserted, withPrivate.rows.length);
    const m = (await rebuild(psqlTransport(c, db, U3))).metrics;
    assert.equal(m.private_excluded, withPrivate.report.records.privateIncluded);
  });

  await t.test("capacity stop is honoured before uploading", async () => {
    c.sql("alter database imp set lde.capacity_stop_mb = '1';");
    try {
      await assert.rejects(importParsed(await parseExport(exportFiles(10, 90_000)), psqlTransport(c, db, U2)), (e) => e.code === "lde_capacity_stop");
    } finally {
      c.sql("alter database imp reset lde.capacity_stop_mb;");
    }
  });
});
