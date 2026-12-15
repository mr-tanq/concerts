// LDE.4c — songs recognized by the Companion's Ambient mode reach the Vault
// and count like any other listening (owner decision, 15 Dec 2026): the
// upload accepts 'ambient_android', a song heard for 30 s is a counted play
// in the active build and in the projections, a shorter one is kept but not
// counted, History names the app, other sources are unchanged, and the
// tested rollback stops new ambient uploads without deleting stored ones.
// Synthetic data only, throwaway cluster.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit, listMigrations } from "./pg-harness.mjs";
import { owner } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000004c1";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const T0 = Date.parse("2026-12-12T18:00:00Z");
const SIG = "text,integer,date,date,text[],text";

function play(i, over = {}) {
  const start = T0 + i * 300_000;
  const ms = over.played_ms ?? 150_000;
  return {
    id: randomUUID(), seq: i + 1, source: "ambient_android",
    artist: `Radio Artist ${i % 2}`, track: `Radio Song ${i}`, album: null, media_id: null,
    duration_ms: null, played_ms: ms, start_ms: start, end_ms: start + ms + 1_000,
    utc_offset_min: 60, end_reason: "TRACK_CHANGE", flags: 1, ...over,
  };
}

test("LDE.4c ambient plays in the Vault", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("ambient4c");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
  const a = owner(c, db, A);
  const count = (sql) => Number(c.sql(sql, { db }));
  a.call("lde_device_ingest_set", "true", lit("ENABLE COMPANION HISTORY UPLOADS"));
  const token = randomBytes(32);
  const dev = c.as("anon", `select public.lde_device_pair(${lit(a.call("lde_device_pairing_code", lit("Synthetic phone")).code)}, ${lit(sha(token))});`, { db, json: true });
  const upload = (plays) => c.as("anon", `select public.lde_device_upload(${lit(dev.device_id)}::uuid, ${lit(token.toString("hex"))}, ${lit(JSON.stringify(plays))}::jsonb);`, { db, json: true });

  const heard = play(0);                                  // 2.5 min of a radio song: counted
  const long = play(1, { played_ms: 260_000 });           // over 4 min: counted either way
  const brief = play(2, { played_ms: 20_000 });           // a jingle: kept, not counted
  const spotify = play(3, { source: "spotify_android", media_id: "spotify:track:s3", duration_ms: null, played_ms: 150_000, flags: 0 });

  await t.test("the upload accepts ambient plays and stores them as app 4 with the natural-end code", () => {
    const r = upload([heard, long, brief, spotify]);
    assert.equal(r.accepted, 4);
    assert.ok(r.acks.every((x) => x.s === "accepted"), JSON.stringify(r.acks));
    const rows = c.sql(`select json_object_agg(st.track_raw, json_build_array(co.app, x.reason_end, x.content))
      from lde.observations x join lde.source_tracks st on st.id = x.source_track_id
      join lde.companion_observations co on co.observation_id = x.id where x.owner_id = ${lit(A)}`, { db, json: true });
    assert.deepEqual(rows, {
      "Radio Song 0": [4, 1, "music"], "Radio Song 1": [4, 1, "music"], "Radio Song 2": [4, 1, "music"],
      "Radio Song 3": [1, null, "music"],
    }, "only ambient carries the natural-end code; Spotify stays as before");
    // Retries are duplicates, as for every source.
    assert.equal(upload([heard]).duplicate, 1);
    // Sources nobody reviewed are still refused.
    assert.equal(upload([play(9, { source: "android_media" })]).acks[0].c, "source_not_allowed");
  });

  await t.test("History names the app and agrees with the Vault before any build", () => {
    const p = a.call("lde_listening_history", "null", "10", "null", "null", "null", lit("UTC"));
    const byTrack = Object.fromEntries(p.items.map((x) => [x.track, x]));
    assert.equal(byTrack["Radio Song 0"].app, "ambient_android");
    assert.equal(byTrack["Radio Song 0"].provisional, "qualified");
    assert.equal(byTrack["Radio Song 1"].provisional, "qualified");
    assert.equal(byTrack["Radio Song 2"].provisional, "not_qualified");
    assert.equal(byTrack["Radio Song 3"].app, "spotify_android");
    assert.equal(byTrack["Radio Song 3"].provisional, "indeterminate", "Spotify without a length is unchanged");
  });

  await t.test("in the active build, a heard ambient song is a counted play like any other", () => {
    a.rebuild();
    const q = c.sql(`select json_object_agg(st.track_raw, l.qualification) from lde.listens l
      join lde.owner_state s on s.owner_id = ${lit(A)} and s.active_build_id = l.build_id
      join lde.observations x on x.id = l.id join lde.source_tracks st on st.id = x.source_track_id`, { db, json: true });
    assert.deepEqual(q, { "Radio Song 0": "qualified", "Radio Song 1": "qualified", "Radio Song 2": "not_qualified", "Radio Song 3": "indeterminate" });
    const p = a.call("lde_listening_history", "null", "10", "null", "null", "null", lit("UTC"));
    for (const x of p.items) if (x.canonical.state === "listen") assert.equal(x.provisional, x.canonical.qualification, x.track);
    // The counted plays reach the statistics with no special marker: they
    // are ordinary companion listens of ordinary artists and recordings.
    assert.equal(count(`select count(*) from lde.artists where owner_id = ${lit(A)} and display_name like 'Radio Artist %'`), 2);
    const counted = count(`select coalesce(sum(d.plays_counted), 0) from lde.agg_daily_artist d join lde.owner_state s
      on s.active_build_id = d.build_id where s.owner_id = ${lit(A)}`);
    assert.equal(counted, 2, "the two heard ambient songs; the jingle and the length-less Spotify play are not counted");
  });

  await t.test("rollback: new ambient uploads are refused, stored ones are kept", () => {
    const before = count(`select count(*) from lde.companion_observations where owner_id = ${lit(A)} and app = 4`);
    c.loadFile(path.join("supabase/ops/lde4c-rollback.sql"), db);
    assert.equal(upload([play(5)]).acks[0].c, "source_not_allowed");
    assert.equal(count(`select count(*) from lde.companion_observations where owner_id = ${lit(A)} and app = 4`), before, "nothing deleted");
    const p = a.call("lde_listening_history", "null", "10", "null", "null", "null", lit("UTC"));
    assert.equal(p.items.find((x) => x.track === "Radio Song 0").app, null, "History shows them without an app name");
    // The functions are exactly LDE.4b's and LDE.6c's again.
    const fresh = c.createDb("ambient4c_ref");
    c.bootstrap(fresh, { upTo: "20261214999999" });
    const bodies = (d) => c.sql(`select json_object_agg(p.proname, md5(p.prosrc)) from pg_proc p
      where p.oid in (to_regprocedure('public.lde_device_upload(uuid,text,jsonb)'), to_regprocedure('public.lde_listening_history(${SIG})'))`, { db: d, json: true });
    assert.deepEqual(bodies(db), bodies(fresh));
    const grants = (d) => c.sql(`select json_object_agg(p.proname, json_build_array(has_function_privilege('anon', p.oid, 'EXECUTE'),
        has_function_privilege('authenticated', p.oid, 'EXECUTE'), p.prosecdef, p.proconfig))
      from pg_proc p where p.oid in (to_regprocedure('public.lde_device_upload(uuid,text,jsonb)'), to_regprocedure('public.lde_listening_history(${SIG})'))`, { db: d, json: true });
    assert.deepEqual(grants(db), grants(fresh));
    // And forward again: the migration re-applies cleanly.
    c.loadFile(listMigrations().find((m) => m.includes("lde4c_ambient_ingest")), db);
    assert.equal(upload([play(6)]).accepted, 1);
  });
});
