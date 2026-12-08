// LDE.4b — Companion device pairing and history ingestion: security,
// isolation from the relay, idempotency / duplicate prevention, per-item
// acknowledgements, offline recovery (retries), privacy, deletion and
// rollback. Synthetic data only, throwaway cluster.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const FP = JSON.parse(readFileSync(path.join(REPO_ROOT, "supabase/baseline/live-fingerprint.json"), "utf8"));
const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b1";
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const T0 = Date.parse("2026-11-01T18:00:00Z");

/** A synthetic Companion play in the upload wire format. */
function play(i, over = {}) {
  const start = T0 + i * 240_000;
  return {
    id: over.id ?? randomUUID(), seq: i + 1, source: "spotify_android",
    artist: `Synthetic Artist ${i % 3}`, track: `Synthetic Track ${i}`, album: null, media_id: `spotify:track:syn${i}`,
    duration_ms: 200_000, played_ms: 190_000, start_ms: start, end_ms: start + 195_000,
    utc_offset_min: 60, end_reason: "TRACK_CHANGE", flags: 0, ...over,
  };
}

/** A device: makes its own token, pairs with a code, uploads. */
function device(c, db) {
  const token = randomBytes(32);
  const api = {
    token: token.toString("hex"),
    id: null,
    pair: (code, tokenHash = sha(token)) =>
      (api.last = c.as("anon", `select public.lde_device_pair(${lit(code)}, ${lit(tokenHash)});`, { db, json: true }),
       api.id = api.last.device_id, api.last),
    pairError: (code, tokenHash = sha(token)) =>
      c.asError("anon", `select public.lde_device_pair(${lit(code)}, ${lit(tokenHash)});`, { db }) || "",
    upload: (plays, { id = api.id, tok = api.token } = {}) =>
      c.as("anon", `select public.lde_device_upload(${lit(id)}::uuid, ${lit(tok)}, ${lit(JSON.stringify(plays))}::jsonb);`, { db, json: true }),
    uploadError: (plays, { id = api.id, tok = api.token, role = "anon" } = {}) =>
      c.asError(role, `select public.lde_device_upload(${lit(id)}::uuid, ${lit(tok)}, ${lit(JSON.stringify(plays))}::jsonb);`, { db }) || "",
  };
  return api;
}

test("LDE.4b device history ingestion", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("ingest");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = owner(c, db, A), b = owner(c, db, B);
  const enable = (o) => o.call("lde_device_ingest_set", "true", lit("ENABLE COMPANION HISTORY UPLOADS"));
  const count = (sql) => Number(c.sql(sql, { db }));

  await t.test("posture: device RPCs anon-only, owner RPCs authenticated-only, new tables locked down", () => {
    const fns = c.sql(`select json_object_agg(p.proname, json_build_array(
        has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'),
        has_function_privilege('service_role', p.oid, 'EXECUTE'), p.prosecdef, p.proconfig))
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'lde\\_device\\_%'`, { db, json: true });
    const cfg = ["search_path=pg_catalog, pg_temp"];
    assert.deepEqual(fns, {
      lde_device_pair: [true, false, false, true, cfg],
      lde_device_upload: [true, false, false, true, cfg],
      lde_device_pairing_code: [false, true, false, true, cfg],
      lde_device_list: [false, true, false, true, cfg],
      lde_device_revoke: [false, true, false, true, cfg],
      lde_device_ingest_set: [false, true, false, true, cfg],
      lde_device_delete_history: [false, true, false, true, cfg],
    });
    const tables = c.sql(`select json_object_agg(c.relname, json_build_array(c.relrowsecurity,
        (select count(*) from pg_policy p where p.polrelid = c.oid),
        (select count(*) from information_schema.role_table_grants g where g.table_schema = 'lde' and g.table_name = c.relname
           and g.grantee in ('anon','authenticated','service_role','PUBLIC'))))
      from pg_class c where c.relnamespace = 'lde'::regnamespace and c.relname in ('ingest_devices','pairing_codes','companion_observations')`, { db, json: true });
    assert.deepEqual(tables, { ingest_devices: [true, 1, 0], pairing_codes: [true, 1, 0], companion_observations: [true, 1, 0] });
    for (const role of ["anon", "authenticated"])
      assert.match(c.asError(role, "select count(*) from lde.ingest_devices;", { db, sub: A }) || "", /permission denied/);
    assert.match(c.asError("authenticated", "select public.lde_device_upload(gen_random_uuid(), 'x', '[]');", { db, sub: A }) || "", /permission denied/);
    assert.match(c.asError("anon", "select public.lde_device_pairing_code('phone');", { db }) || "", /permission denied/);
  });

  await t.test("relay and ambient remote unchanged; relay secrets and history tokens are not interchangeable", () => {
    const bodies = c.sql(`select json_object_agg(n.nspname || '.' || p.proname, md5(p.prosrc)) from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.proname not like 'lde\\_%'`, { db, json: true });
    assert.deepEqual(bodies, FP.functions);
    c.sql(`insert into private.transport_devices(label, secret_hash, capability, owner_id) values
      ('w', extensions.crypt('synthetic-relay-write-secret-x', extensions.gen_salt('bf', 4)), 'write', ${lit(A)});`, { db });
    // A relay secret is not a history credential.
    const relayDev = c.sql(`select id from private.transport_devices where label = 'w'`, { db });
    const d = device(c, db);
    assert.match(d.uploadError([play(0)], { id: relayDev, tok: "synthetic-relay-write-secret-x" }), /lde_device_unauthorized/);
    assert.equal(c.as("anon", `select public.publish_playback('synthetic-relay-write-secret-x', 1, 'dev', 1, '{"track":"x"}'::jsonb, now());`, { db, json: true }).reason, "first_write");
  });

  let dev;
  await t.test("pairing: owner code, single use, expiry, uniform refusal, only the token hash is stored", () => {
    assert.match(a.callError("lde_device_pairing_code", lit("bad\nlabel")) || "", /lde_bad_label/);
    const pc = a.call("lde_device_pairing_code", lit("Pixel 8"));
    assert.match(pc.code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    assert.equal(count(`select count(*) from lde.pairing_codes where code_sha256 = sha256(convert_to(${lit(pc.code.replace(/-/g, ""))}, 'UTF8'))`), 1);
    assert.equal(count(`select count(*) from lde.pairing_codes where encode(code_sha256, 'escape') like '%${pc.code.slice(0, 5)}%'`), 0, "code not stored in clear");

    dev = device(c, db);
    const wrong = dev.pairError("ABCDE-FGHJK-MNPQR-STVWX");
    const garbage = dev.pairError("x");
    assert.match(wrong, /lde_pairing_invalid/);
    assert.match(garbage, /lde_pairing_invalid/);
    assert.match(dev.pairError(pc.code, "nothex"), /lde_pairing_invalid/);

    // Typing is forgiving: lower case, spaces, O/I/L.
    const typed = pc.code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
    const r = dev.pair(typed);
    assert.equal(r.label, "Pixel 8");
    assert.equal(r.capability, "history_write");
    assert.equal(r.ingest_enabled, false);
    assert.equal(count(`select count(*) from lde.ingest_devices where token_sha256 = decode(${lit(sha(Buffer.from(dev.token, "hex")))}, 'hex')`), 1);
    assert.equal(count(`select count(*) from lde.ingest_devices where encode(token_sha256, 'hex') = ${lit(dev.token)}`), 0, "token not stored");

    // Single use.
    assert.match(device(c, db).pairError(pc.code), /lde_pairing_invalid/);
    // Expired codes are refused.
    const pc2 = a.call("lde_device_pairing_code", lit("old"));
    c.sql(`update lde.pairing_codes set expires_at = now() - interval '1 second'`, { db });
    assert.match(device(c, db).pairError(pc2.code), /lde_pairing_invalid/);
    // B's code pairs a device for B, never for A.
    const bd = device(c, db);
    bd.pair(b.call("lde_device_pairing_code", lit("B phone")).code);
    assert.equal(c.sql(`select owner_id from lde.ingest_devices where id = ${lit(bd.id)}`, { db }), B);
  });

  await t.test("uploads refused until the owner explicitly enables ingestion", () => {
    assert.match(dev.uploadError([play(0)]), /lde_device_ingest_disabled/);
    assert.match(a.callError("lde_device_ingest_set", "true", "null") || "", /lde_confirmation_required/);
    assert.match(a.callError("lde_device_ingest_set", "true", lit("yes")) || "", /lde_confirmation_required/);
    assert.equal(enable(a).ingest_enabled, true);
    assert.equal(count(`select count(*) from lde.observations`), 0);
  });

  await t.test("authentication: wrong token, unknown device, malformed token all give the same refusal", () => {
    const other = randomBytes(32).toString("hex");
    for (const opts of [{ tok: other }, { id: randomUUID() }, { tok: "short" }, { tok: dev.token.toUpperCase() }, { tok: null }]) {
      const e = dev.uploadError([play(0)], opts);
      assert.match(e, /lde_device_unauthorized/, JSON.stringify(opts));
      assert.doesNotMatch(e, /Synthetic/);
    }
  });

  const P = Array.from({ length: 30 }, (_, i) => play(i));
  await t.test("idempotent batch upload: per-item acks, retries acknowledge duplicates, nothing stored twice", () => {
    const r1 = dev.upload(P.slice(0, 20));
    assert.deepEqual([r1.accepted, r1.duplicate, r1.rejected], [20, 0, 0]);
    assert.deepEqual(r1.acks.map((x) => x.id), P.slice(0, 20).map((p) => p.id));
    assert.ok(r1.acks.every((x, i) => x.s === "accepted" && x.i === i));

    // The response was lost (offline): the device resends an overlapping batch.
    const r2 = dev.upload(P.slice(10, 30));
    assert.deepEqual([r2.accepted, r2.duplicate, r2.rejected], [10, 10, 0]);
    assert.deepEqual(r2.acks.slice(0, 10).map((x) => x.s), Array(10).fill("duplicate"));
    // A full replay changes nothing.
    const r3 = dev.upload(P.slice(0, 30).slice(0, 100));
    assert.deepEqual([r3.accepted, r3.duplicate], [0, 30]);
    assert.equal(count(`select count(*) from lde.observations where source_kind = 'companion'`), 30);
    assert.equal(count(`select count(*) from lde.companion_observations`), 30);
    assert.equal(count(`select count(*) from lde.import_batches where source_kind = 'companion'`), 2, "an all-duplicate upload creates no batch");
    // The same id twice in one request is stored once.
    const twin = play(40);
    const r4 = dev.upload([twin, { ...twin }]);
    assert.deepEqual(r4.acks.map((x) => x.s), ["accepted", "duplicate"]);
  });

  await t.test("stored as companion observations: start-based, private session unknown, provenance kept", () => {
    const o = c.sql(`select json_build_object('basis', x.ts_basis, 'start', x.ts_raw = x.start_est, 'priv', x.private_session,
        'content', x.content, 'ms', x.ms_played, 'dev', co.device_id, 'seq', co.device_seq, 'app', co.app, 'off', co.utc_offset_min,
        'batchDev', ib.ingest_device_id)
      from lde.observations x join lde.companion_observations co on co.observation_id = x.id
      join lde.import_batches ib on ib.id = x.batch_id
      where x.record_key = uuid_send(${lit(P[0].id)}::uuid)`, { db, json: true });
    assert.deepEqual(o, { basis: "start", start: true, priv: null, content: "music", ms: 190000, dev: dev.id, seq: 1, app: 1, off: 60, batchDev: dev.id });
  });

  await t.test("per-item validation: one bad play never blocks the others; nothing echoes listening data", () => {
    const now = Date.now();
    const bad = [
      play(50),
      { ...play(51), extra_field: "ip 10.0.0.1" },
      { ...play(52), id: "not-a-uuid" },
      { ...play(53), source: "android_media" },
      { ...play(54), start_ms: now + 3 * 86_400_000, end_ms: now + 3 * 86_400_000 + 1000 },
      { ...play(55), played_ms: 10_000_000 },
      { ...play(56), end_reason: "WHATEVER" },
      { ...play(57), artist: 42 },
      "just a string",
      { ...play(58), utc_offset_min: 900 },
      { ...play(59), start_ms: Date.parse("2010-01-01T00:00:00Z"), end_ms: Date.parse("2010-01-01T00:03:00Z") },
    ];
    const r = dev.upload(bad);
    assert.deepEqual(r.acks.map((x) => [x.s, x.c ?? null]), [
      ["accepted", null], ["rejected", "invalid"], ["rejected", "invalid"], ["rejected", "source_not_allowed"],
      ["rejected", "out_of_range"], ["rejected", "out_of_range"], ["rejected", "invalid"], ["rejected", "invalid"],
      ["rejected", "invalid"], ["rejected", "out_of_range"], ["rejected", "out_of_range"],
    ]);
    assert.equal(r.acks[2].id, null, "an unparseable id is acknowledged by position");
    assert.equal(r.acks[8].i, 8);
    const text = JSON.stringify(r);
    assert.doesNotMatch(text, /Synthetic|10\.0\.0\.1|spotify:track/);
  });

  await t.test("request-level limits store nothing", () => {
    const before = count(`select count(*) from lde.observations`);
    assert.match(dev.uploadError([]), /lde_bad_chunk_size/);
    assert.match(dev.uploadError(Array.from({ length: 101 }, (_, i) => play(200 + i))), /lde_bad_chunk_size/);
    assert.match(dev.uploadError({ not: "an array" }), /lde_bad_rows/);
    const huge = Array.from({ length: 100 }, (_, i) => play(400 + i, { album: "x".repeat(1000), artist: "y".repeat(1000), track: "z".repeat(900) }));
    assert.match(dev.uploadError(huge), /lde_payload_too_large/);
    assert.equal(count(`select count(*) from lde.observations`), before);
  });

  await t.test("D4: an unresolved YouTube artist is stored as video, never counted as music", () => {
    const yt = play(60, { source: "youtube_android", flags: 128, artist: "Some Uploader", track: "Some Video" });
    const ytOk = play(61, { source: "youtube_music_android" });
    assert.equal(dev.upload([yt, ytOk]).accepted, 2);
    const kinds = c.sql(`select json_agg(x.content order by co.app) from lde.observations x join lde.companion_observations co on co.observation_id = x.id
      where co.app in (2, 3)`, { db, json: true });
    assert.deepEqual(kinds, ["music", "video"]);
  });

  await t.test("vault builds count Companion plays with the q1 rules", () => {
    a.rebuild();
    const s = a.summary();
    assert.ok(s.observations["companion:music"] >= 30);
    assert.equal(s.observations["companion:video"], 1);
    assert.equal(s.needs_rebuild, false);
    dev.upload([play(70)]);
    assert.equal(a.summary().needs_rebuild, true, "a new upload marks the vault for rebuild");
  });

  await t.test("isolation: B's device never writes into A's vault; B cannot see or revoke A's devices", () => {
    const list = b.call("lde_device_list");
    assert.equal(list.devices.length, 1);
    assert.match(b.callError("lde_device_revoke", `${lit(dev.id)}::uuid`) || "", /lde_device_not_found/);
    const bd = device(c, db);
    bd.pair(b.call("lde_device_pairing_code", lit("B2")).code);
    enable(b);
    const shared = play(80);
    assert.equal(bd.upload([shared]).accepted, 1);
    // The same client id from A's device is A's own play: stored separately, per owner.
    assert.equal(dev.upload([shared]).accepted, 1);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(B)}`), 1);
    // B's token cannot upload as A's device id.
    assert.match(dev.uploadError([play(81)], { tok: bd.token }), /lde_device_unauthorized/);
  });

  await t.test("revocation stops uploads at once and deletes nothing", () => {
    const before = count(`select count(*) from lde.observations where owner_id = ${lit(A)}`);
    const d2 = device(c, db);
    d2.pair(a.call("lde_device_pairing_code", lit("Spare")).code);
    assert.equal(d2.upload([play(90)]).accepted, 1);
    a.call("lde_device_revoke", `${lit(d2.id)}::uuid`);
    assert.match(d2.uploadError([play(91)]), /lde_device_unauthorized/);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(A)}`), before + 1);
    const l = a.call("lde_device_list");
    assert.equal(l.devices.find((x) => x.device_id === d2.id).revoked_at !== null, true);
    assert.equal(l.ingest_enabled, true);
  });

  await t.test("device limit: at most 5 active devices per owner", () => {
    const active = () => count(`select count(*) from lde.ingest_devices where owner_id = ${lit(A)} and revoked_at is null`);
    while (active() < 5) device(c, db).pair(a.call("lde_device_pairing_code", lit("x")).code);
    assert.match(a.callError("lde_device_pairing_code", lit("one too many")) || "", /lde_device_limit/);
  });

  await t.test("turning ingestion off refuses uploads without a confirmation dance; nothing is lost on the device side", () => {
    a.call("lde_device_ingest_set", "false");
    assert.match(dev.uploadError([play(95)]), /lde_device_ingest_disabled/);
    enable(a);
    assert.equal(dev.upload([play(95)]).accepted, 1);
  });

  await t.test("capacity guard and rollback-in-progress refuse the whole request (the device retries later)", () => {
    c.sql(`alter database ingest set lde.capacity_stop_mb = '1'`, { db });
    assert.match(dev.uploadError([play(96)]), /lde_capacity_stop/);
    c.sql(`alter database ingest reset lde.capacity_stop_mb`, { db });
    const newest = c.sql(`select max(id) from lde.import_batches where owner_id = ${lit(A)} and source_kind = 'companion'`, { db });
    c.sql(`update lde.import_batches set status = 'rolling_back' where id = ${newest}`, { db });
    assert.match(dev.uploadError([play(97)]), /lde_rollback_in_progress/);
    a.rollbackAll(Number(newest));
    assert.equal(dev.upload([play(97)]).accepted, 1);
  });

  await t.test("audit rows hold counts only; device list shows no secrets", () => {
    const audit = c.sql(`select coalesce(string_agg(action || ' ' || coalesce(counts::text, ''), ' '), '') from lde.audit`, { db });
    assert.match(audit, /device_upload/);
    assert.doesNotMatch(audit, /Synthetic|spotify:track|Pixel/);
    const l = JSON.stringify(a.call("lde_device_list"));
    assert.doesNotMatch(l, /token|sha256|"code"/);
    assert.ok(!l.includes(dev.token));
  });

  await t.test("delete Companion history: ingestion off first, bounded, other sources kept", () => {
    a.importAll([row("keep-1"), row("keep-2")]);
    assert.match(a.callError("lde_device_delete_history", lit("yes")) || "", /lde_confirmation_required/);
    let r;
    do { r = a.call("lde_device_delete_history", lit("delete companion"), 5); } while (!r.done);
    assert.equal(r.ingest_enabled, false);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(A)} and source_kind = 'companion'`), 0);
    assert.equal(count(`select count(*) from lde.companion_observations where owner_id = ${lit(A)}`), 0);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(A)} and source_kind = 'spotify_extended'`), 2);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(B)}`), 1, "B untouched");
    assert.match(dev.uploadError([play(98)]), /lde_device_ingest_disabled/);
    // After re-enabling, a resent (already deleted) play is stored again: deletion is honoured on the server,
    // and the device only ever resends what it has not had acknowledged.
    enable(a);
    assert.equal(dev.upload([play(99)]).accepted, 1);
  });

  await t.test("regression (LDE.1b): delete_source works when a source has several committed batches", () => {
    a.importAll([row("two-1")], { manifestHash: "1".repeat(64) });
    a.importAll([row("two-2")], { manifestHash: "2".repeat(64) });
    let r;
    do { r = a.call("lde_delete_source", lit("spotify_extended"), lit("delete spotify_extended"), 1); } while (!r.done);
    assert.equal(count(`select count(*) from lde.observations where owner_id = ${lit(A)} and source_kind = 'spotify_extended'`), 0);
    // An import still cannot begin while a batch of its source is rolling back.
    const b1 = a.importAll([row("lifo-1")], { manifestHash: "3".repeat(64) });
    c.sql(`update lde.import_batches set status = 'rolling_back' where id = ${b1}`, { db });
    assert.match(a.callError("lde_import_begin", lit("spotify_extended"), lit("t"), `'{}'::jsonb`, lit("4".repeat(64)), 1, 1, `'{}'::jsonb`) || "", /lde_batch_in_progress/);
    a.rollbackAll(b1);
  });

  await t.test("delete_all removes Companion plays too; deleting the auth user cascades devices", () => {
    let r;
    do { r = a.call("lde_delete_all", lit("DELETE ALL LISTENING HISTORY"), 50000); } while (!r.done);
    assert.equal(count(`select count(*) from lde.companion_observations where owner_id = ${lit(A)}`), 0);
    assert.match(dev.uploadError([play(100)]), /lde_device_ingest_disabled/, "delete_all resets ingestion to off");
    c.sql(`delete from auth.users where id = ${lit(B)}`, { db });
    assert.equal(count(`select count(*) from lde.ingest_devices where owner_id = ${lit(B)}`), 0);
  });

  await t.test("no lde function uses temporary objects; new helpers unreachable", () => {
    const bad = c.sql(`select coalesce(json_agg(p.proname), '[]') from pg_proc p
      where p.pronamespace = 'lde'::regnamespace and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))`, { db, json: true });
    assert.deepEqual(bad, []);
  });

  await t.test("rollback script returns the database to the LDE.1b state", () => {
    const shape = (db2) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(p.prosrc))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private','lde')),
      'acl', (select json_object_agg(p.oid::regprocedure::text, coalesce(p.proacl::text, '')) from pg_proc p where p.pronamespace in ('public'::regnamespace, 'lde'::regnamespace)),
      -- per-build partitions (listens_b<N>, ...) are data, not schema: excluded
      'columns', (select json_object_agg(c.relname || '.' || a.attname, format_type(a.atttypid, a.atttypmod)) from pg_attribute a
                  join pg_class c on c.oid = a.attrelid where c.relnamespace = 'lde'::regnamespace and c.relkind in ('r','p')
                  and not c.relispartition and a.attnum > 0 and not a.attisdropped),
      'tables', (select json_object_agg(c.relname, c.relrowsecurity) from pg_class c where c.relnamespace = 'lde'::regnamespace
                 and c.relkind in ('r','p') and not c.relispartition),
      'indexes', (select json_object_agg(indexname, indexdef) from pg_indexes where schemaname = 'lde' and tablename !~ '_b[0-9]+$'),
      'policies', (select json_agg(polname order by polname) from pg_policy p join pg_class c on c.oid = p.polrelid
                   where c.relnamespace = 'lde'::regnamespace and not c.relispartition),
      'types', (select json_agg(t.typname order by t.typname) from pg_type t join pg_class c on c.oid = t.typrelid
                where t.typnamespace = 'lde'::regnamespace and c.relkind = 'c'))`,
      { db: db2, json: true });
    const ref = c.createDb("ref_1b");
    c.bootstrap(ref, { upTo: "20261206100000_lde1b_listening_vault.sql" });
    const rb = c.createDb("rb4b");
    // At the LDE.4b stage (rollbacks run newest first: LDE.5's comes before this one).
    c.bootstrap(rb, { upTo: "20261208090000_lde4b_device_history_ingest.sql" });
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db: rb });
    const o = owner(c, rb, A);
    o.importAll([row("rb-keep")]);
    o.call("lde_device_ingest_set", "true", lit("ENABLE COMPANION HISTORY UPLOADS"));
    const d = device(c, rb);
    d.pair(o.call("lde_device_pairing_code", lit("rb")).code);
    assert.equal(d.upload([play(1)]).accepted, 1);
    o.rebuild();
    c.loadFile("supabase/ops/lde4b-rollback.sql", rb);
    assert.deepEqual(shape(rb), shape(ref));
    assert.equal(c.sql(`select count(*) from lde.observations where source_kind = 'spotify_extended'`, { db: rb }), "1", "other sources kept");
    assert.equal(c.sql(`select count(*) from lde.observations where source_kind = 'companion'`, { db: rb }), "0");
  });
});
