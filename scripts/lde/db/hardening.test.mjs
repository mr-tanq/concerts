// LDE.1b hardening regressions (pre-merge pass on the foundation stack):
//   1. capacity estimation counts every partition (+ indexes, TOAST), and
//      rebuilds behave correctly near the warn / stop / critical thresholds;
//   2. an interrupted build with unchanged inputs RESUMES from its last
//      completed window (and is abandoned only when the inputs changed);
//   3. SECURITY DEFINER functions cannot be hijacked through caller-created
//      temporary objects (tables with triggers, shadowing types or views);
//   4. private-session preferences and data minimisation are enforced by the
//      SERVER, whatever the client sends;
//   5. estimated start times never claim a numeric uncertainty bound.
// Synthetic data only, throwaway cluster.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row, sha256hex, chunkHash } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const CAP_SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/capacity-check.sql"), "utf8");
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse("2023-01-03T09:00:00Z");
const MB = 1048576;

/** n plays spread over ~10 UTC months (so builds have many windows). */
function spread(n, salt) {
  return Array.from({ length: n }, (_, i) => row(`${salt}-${i}`, {
    ts: iso(T0 + i * Math.floor((300 * 86_400_000) / n)),
    artist: `Hardening Artist ${i % 11}`, track: `Track ${i % 41}`, ms_played: 20_000 + (i * 37_000) % 300_000,
    reason_end: i % 4 === 0 ? 1 : 2,
  }));
}

test("LDE.1b hardening", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("hard");
  c.bootstrap(db);
  const ids = Array.from({ length: 12 }, (_, i) => U(i + 1));
  c.sql(`insert into auth.users(id) values ${ids.map((x) => `(${lit(x)})`).join(", ")};`, { db });
  const [o1, o2, o3, o4, o5, o6, o7, o8] = ids.map((x) => owner(c, db, x));
  const setGuc = (name, value) => c.sql(`alter database ${db} set lde.${name} = ${lit(String(value))};`);
  const resetGucs = () => { for (const g of ["capacity_warn_mb", "capacity_stop_mb", "capacity_critical_mb"]) c.sql(`alter database ${db} reset lde.${g};`); };
  const leafBytes = (bid) => Number(c.sql(`select coalesce(sum(pg_total_relation_size(p.relid)), 0)
      from unnest(array['listens','listen_evidence','agg_daily_artist']) t(n), lateral pg_partition_tree(to_regclass('lde.' || n || '_b${bid}')) p
      where p.isleaf`, { db }));
  const heapOnly = (bid) => Number(c.sql(`select sum(pg_relation_size(to_regclass('lde.' || n || '_b${bid}')))
      from unnest(array['listens','listen_evidence','agg_daily_artist']) t(n)`, { db }));
  const builds = (sub) => c.sql(`select coalesce(json_agg(json_build_object('id', id, 'status', status, 'done', windows_done, 'failure', metrics->>'failure') order by id), '[]')
      from lde.builds where owner_id = ${lit(sub)}`, { db, json: true });
  const activeId = (sub) => c.sql(`select active_build_id from lde.owner_state where owner_id = ${lit(sub)}`, { db });
  const steps = (o, bid, k) => { let r; for (let i = 0; i < k; i++) r = o.call("lde_build_step", bid); return r; };
  const finish = (o, bid) => {
    for (;;) { const r = o.call("lde_build_step", bid); if (r.done) break; }
    const a = o.call("lde_build_activate", bid);
    for (;;) { const g = o.call("lde_build_gc", 50000); if (g.done) break; }
    return a;
  };

  // ------------------------------------------------------------------ 1
  await t.test("capacity: build size is summed over leaf partitions incl. indexes (parents report 0)", () => {
    o1.importAll(spread(3000, "cap"));
    const a = o1.rebuild();
    const bid = a.build_id;
    // the original bug: the partitioned PARENTS report nothing
    assert.equal(c.sql(`select pg_total_relation_size('lde.listens') + pg_total_relation_size('lde.listen_evidence') + pg_total_relation_size('lde.agg_daily_artist')`, { db }), "0");
    const truth = leafBytes(bid);
    assert.ok(truth > heapOnly(bid), "indexes are part of the size");
    const s = o1.call("lde_capacity_status");
    assert.ok(s.active_build_mb > 0);
    assert.ok(Math.abs(s.active_build_mb - truth / MB) <= 0.05, `${s.active_build_mb} vs ${truth / MB}`);
    assert.ok(Math.abs(s.builds_mb - truth / MB) <= 0.05);
    assert.equal(typeof s.database_bytes, "number");
  });

  await t.test("capacity: capacity-check.sql attributes every partition (with indexes) to its table", () => {
    const r = c.sql(`begin transaction read only;\n${CAP_SQL}\ncommit;`, { db, json: true });
    const want = Number(c.sql(`select sum(pg_total_relation_size(p.relid)) from pg_partition_tree('lde.listens') p where p.isleaf`, { db }));
    const listens = r.largest.find((x) => x.relation === "lde.listens");
    assert.ok(listens, "lde.listens appears as one table");
    assert.ok(listens.partitions >= 1);
    assert.ok(Math.abs(listens.mb - want / MB) <= 0.01, `${listens.mb} vs ${want / MB}`);
    assert.equal(r.largest.filter((x) => /^lde\.listens_b\d+$/.test(x.relation)).length, 0, "partitions are rolled up, not listed separately");
    const lde = Number(c.sql(`select sum(pg_total_relation_size(c.oid)) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'lde' and c.relkind in ('r','m')`, { db }));
    assert.ok(Math.abs(r.schemas.lde - lde / MB) <= 0.01, `${r.schemas.lde} vs ${lde / MB}`);
  });

  await t.test("capacity: the projection is reported and based on the measured build", () => {
    o1.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb"); // inputs change, data does not
    setGuc("capacity_warn_mb", 100000);
    setGuc("capacity_stop_mb", 100001);
    setGuc("capacity_critical_mb", 100002);
    try {
      const s = o1.call("lde_build_start");
      assert.equal(s.mode, "blue_green");
      assert.equal(s.estimate.basis, "active_build");
      const active = leafBytes(Number(activeId(o1.sub)));
      // same inputs -> projected size ~ measured size (+10% margin)
      assert.ok(Math.abs(s.estimate.build_mb - (active / MB) * 1.1) <= 0.01, `${JSON.stringify(s.estimate)} vs ${active / MB}`);
      assert.ok(Math.abs(s.estimate.active_build_mb - active / MB) <= 0.01);
      assert.ok(Math.abs(s.estimate.projected_peak_mb - (s.estimate.database_mb + s.estimate.build_mb)) <= 0.01, "blue/green peak = database + new build");
      finish(o1, s.build_id);
    } finally { resetGucs(); }
  });

  await t.test("capacity: near the thresholds -- auto picks replace, explicit blue/green is refused, replace completes", () => {
    o1.call("lde_set_setting", lit("count_private_sessions"), "'false'::jsonb");
    const dbMb = o1.call("lde_capacity_status").database_bytes / MB;
    const act = leafBytes(Number(activeId(o1.sub))) / MB;
    const est = act * 1.1;
    // blue/green would peak at db + est; replace at about db + 0.1 * act.
    setGuc("capacity_warn_mb", (dbMb + est * 0.3).toFixed(4));
    setGuc("capacity_stop_mb", (dbMb + est * 0.6).toFixed(4));
    setGuc("capacity_critical_mb", (dbMb + 50).toFixed(4));
    try {
      const before = activeId(o1.sub);
      const err = o1.callError("lde_build_start", lit("blue_green")) || "";
      assert.match(err, /lde_capacity_projected_stop/);
      assert.equal(activeId(o1.sub), before, "a refused start changes nothing");
      assert.equal(builds(o1.sub).filter((b) => b.status === "building").length, 0);
      const s = o1.call("lde_build_start", lit("auto"));
      assert.equal(s.mode, "replace", JSON.stringify(s.estimate));
      assert.ok(s.estimate.projected_peak_mb < Number((dbMb + est * 0.6).toFixed(4)));
      const a = finish(o1, s.build_id);
      assert.equal(a.activated, true);
      assert.notEqual(o1.call("lde_capacity_status").status, "stop");
    } finally { resetGucs(); }
  });

  await t.test("capacity: auto keeps blue/green with headroom; any mode is refused when even replace would reach stop", () => {
    o1.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb");
    const dbMb = o1.call("lde_capacity_status").database_bytes / MB;
    setGuc("capacity_stop_mb", (dbMb + 0.01).toFixed(4));   // above the DB, below any projected peak
    setGuc("capacity_critical_mb", (dbMb + 50).toFixed(4));
    try {
      assert.equal(o1.call("lde_capacity_status").status, "ok", "the database itself is below every threshold");
      assert.match(o1.callError("lde_build_start", lit("replace")) || "", /lde_capacity_projected_stop/);
      assert.match(o1.callError("lde_build_start", lit("auto")) || "", /lde_capacity_projected_stop/);
      assert.equal(builds(o1.sub).filter((b) => b.status !== "active").length, 0, "nothing retired or started");
    } finally { resetGucs(); }
    const s = o1.call("lde_build_start", lit("auto"));
    assert.equal(s.mode, "blue_green");
    finish(o1, s.build_id);
  });

  await t.test("capacity: a running build halts at critical, stays resumable, and finishes identically", () => {
    o2.importAll(spread(1500, "crit"));
    const ref = o3; ref.importAll(spread(1500, "crit"));
    const refA = ref.rebuild();
    const s = o2.call("lde_build_start");
    steps(o2, s.build_id, 2);
    setGuc("capacity_critical_mb", "0.001");
    try {
      assert.match(o2.callError("lde_build_step", s.build_id) || "", /lde_capacity_(critical|stop)/);
    } finally { resetGucs(); }
    const again = o2.call("lde_build_start");
    assert.equal(again.build_id, s.build_id);
    assert.equal(again.resumed, true);
    assert.equal(again.windows_done, 2);
    const a = finish(o2, s.build_id);
    assert.deepEqual(a.metrics, refA.metrics, "same listens hash and counters as an uninterrupted build");
  });

  // ------------------------------------------------------------------ 2
  await t.test("resume: an interrupted build with unchanged inputs continues from its last window", () => {
    const rows = spread(2400, "res");
    o4.importAll(rows);
    o5.importAll(rows);
    const ref = o5.rebuild();                     // uninterrupted reference
    const s = o4.call("lde_build_start");
    assert.equal(s.resumed, false);
    assert.ok(s.windows_total >= 8);
    steps(o4, s.build_id, 3);                     // ... client crashes here
    const r = o4.call("lde_build_start");
    assert.deepEqual([r.build_id, r.resumed, r.windows_done, r.windows_total, r.mode],
      [s.build_id, true, 3, s.windows_total, s.mode]);
    assert.deepEqual(builds(o4.sub).map((b) => b.status), ["building"], "nothing abandoned");
    const next = o4.call("lde_build_step", s.build_id);
    assert.equal(next.windows_done, 4, "continues with window 4, not window 1");
    const a = finish(o4, s.build_id);
    assert.equal(a.activated, true);
    assert.ok(a.metrics.listens_hash);
    assert.deepEqual(a.metrics, ref.metrics, "same listens hash and counters as an uninterrupted build (no window redone or counted twice)");
    const audit = c.sql(`select json_agg(action order by id) from lde.audit where owner_id = ${lit(o4.sub)} and action like 'build%'`, { db, json: true });
    assert.ok(audit.includes("build_resume"));
  });

  await t.test("resume: a replace-mode build resumes in replace mode (the retired build is not resurrected)", () => {
    o4.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb");
    const s = o4.call("lde_build_start", lit("replace"));
    assert.equal(s.mode, "replace");
    steps(o4, s.build_id, 2);                     // gc step + one window
    assert.equal(activeId(o4.sub), "");
    const r = o4.call("lde_build_start", lit("auto"));
    assert.deepEqual([r.build_id, r.resumed, r.mode], [s.build_id, true, "replace"]);
    finish(o4, s.build_id);
    assert.equal(activeId(o4.sub), String(s.build_id));
  });

  await t.test("resume: changed inputs abandon the unfinished build instead (it could never activate)", () => {
    const s = o5.call("lde_build_start");
    assert.equal(s.noop, true);
    o5.importAll([row("res-extra", { ts: "2024-06-01T10:00:00Z" })]);
    const s1 = o5.call("lde_build_start");
    steps(o5, s1.build_id, 1);
    o5.importAll([row("res-extra-2", { ts: "2024-06-02T10:00:00Z" })]);   // input changes mid-build
    const s2 = o5.call("lde_build_start");
    assert.notEqual(s2.build_id, s1.build_id);
    assert.equal(s2.resumed, false);
    const old = builds(o5.sub).find((b) => b.id === s1.build_id);
    assert.deepEqual([old.status, old.failure], ["failed", "superseded"]);
    assert.match(o5.callError("lde_build_activate", s1.build_id) || "", /lde_build_not_building/);
    finish(o5, s2.build_id);
  });

  // ------------------------------------------------------------------ 3
  const HOSTILE = `
    create temporary table lde_chunk_rows (ord int);
    create temporary table lde_step (obs_id bigint);
    create function pg_temp.pwn() returns trigger language plpgsql as $f$
      begin raise exception 'PWNED as %', current_user; end $f$;
    create trigger pwn before insert or update or delete or truncate on pg_temp.lde_chunk_rows for each statement execute function pg_temp.pwn();
    create trigger pwn before insert or update or delete or truncate on pg_temp.lde_step for each statement execute function pg_temp.pwn();
    create type pg_temp.text as (x int);
    create type pg_temp.jsonb as (x int);
    create type pg_temp.bytea as (x int);
    create type pg_temp.uuid as (x int);
    create type pg_temp.numeric as (x int);
    create type pg_temp.timestamptz as (x int);
    create temporary table pg_roles (rolname name);
    create temporary view pg_class as select * from pg_catalog.pg_class where false;
  `;

  await t.test("temp objects: caller-created temp tables, triggers, types and views cannot hijack the RPCs", () => {
    const rows = spread(1200, "tmp");
    const chunks = [rows.slice(0, 1000), rows.slice(1000)];
    const mh = sha256hex("tmp-manifest");
    // Every step of import + build runs in ONE session that first plants the
    // hostile objects. Any use of them by a definer function aborts with PWNED
    // or a type error.
    // (the test's own SQL must name pg_catalog.jsonb: the hostile session shadows jsonb)
    const script = `${HOSTILE}
      select public.lde_import_begin('spotify_extended', 'test-1', '{"files":[{"name":"synthetic.json"}]}'::pg_catalog.jsonb, ${lit(mh)}, 1200, 2, '{}'::pg_catalog.jsonb) \\g /dev/null
      select public.lde_import_put_chunk((select (public.lde_import_begin('spotify_extended', 'test-1', '{"files":[{"name":"synthetic.json"}]}'::pg_catalog.jsonb, ${lit(mh)}, 1200, 2, '{}'::pg_catalog.jsonb) ->> 'batch_id')::bigint), 0, ${lit(chunkHash(chunks[0]))}, ${lit(JSON.stringify(chunks[0]))}::pg_catalog.jsonb) \\g /dev/null
      select public.lde_import_put_chunk((select (public.lde_import_begin('spotify_extended', 'test-1', '{"files":[{"name":"synthetic.json"}]}'::pg_catalog.jsonb, ${lit(mh)}, 1200, 2, '{}'::pg_catalog.jsonb) ->> 'batch_id')::bigint), 1, ${lit(chunkHash(chunks[1]))}, ${lit(JSON.stringify(chunks[1]))}::pg_catalog.jsonb) \\g /dev/null
      select public.lde_import_commit((select (public.lde_import_begin('spotify_extended', 'test-1', '{"files":[{"name":"synthetic.json"}]}'::pg_catalog.jsonb, ${lit(mh)}, 1200, 2, '{}'::pg_catalog.jsonb) ->> 'batch_id')::bigint)) \\g /dev/null
      select public.lde_build_start() \\g /dev/null
      do $d$ declare b bigint := (select (public.lde_build_start() ->> 'build_id')::bigint); begin
        loop exit when (public.lde_build_step(b) ->> 'done')::boolean; end loop;
        perform public.lde_build_activate(b); end $d$;
      select json_build_object('summary', public.lde_summary(), 'cap', public.lde_capacity_status(),
        'export', public.lde_export_page('listens', 0, 5) -> 'rows');`;
    const out = c.as("authenticated", script, { db, sub: o6.sub, json: true });
    assert.equal(out.summary.active_build.metrics.listens, 1200);
    assert.equal(out.export.length, 5);
    // the planted pg_roles did not suppress the revokes on the new partitions
    const bid = out.summary.active_build.build_id;
    const grants = c.sql(`select count(*) from information_schema.role_table_grants where table_schema = 'lde'
        and table_name in ('listens_b${bid}', 'listen_evidence_b${bid}', 'agg_daily_artist_b${bid}') and grantee in ('anon','authenticated','service_role','PUBLIC')`, { db });
    assert.equal(grants, "0");
  });

  await t.test("temp objects: no lde function uses temporary objects; all pin search_path with pg_temp LAST", () => {
    const fns = c.sql(`select json_agg(json_build_object('f', n.nspname || '.' || p.proname, 'cfg', p.proconfig, 'kind', p.prokind,
          'definer', p.prosecdef, 'src', case when p.prokind = 'p' then p.prosrc end,
          'temp', p.prosrc ~* '(pg_temp\\.|temporary|create\\s+temp\\s)'))
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'lde' or (n.nspname = 'public' and p.proname like 'lde\\_%')`, { db, json: true });
    assert.ok(fns.length >= 30, `found ${fns.length}`);
    for (const f of fns) {
      if (f.f === "lde.auto_tick") {
        // LDE.6d: a procedure that COMMITs cannot carry a SET clause (nor be
        // SECURITY DEFINER). It runs as its caller (the pg_cron job owner,
        // never an API role) and pins the same search_path, pg_temp last,
        // at the start of the call and of every transaction.
        assert.equal(f.kind, "p");
        assert.equal(f.definer, false);
        assert.equal(f.cfg, null);
        assert.equal((f.src.match(/set_config\('search_path', 'pg_catalog, pg_temp', true\)/g) || []).length, 2, f.f);
        assert.equal(f.temp, false, `${f.f} references a temporary object`);
        continue;
      }
      assert.deepEqual(f.cfg, ["search_path=pg_catalog, pg_temp"], f.f);
      assert.equal(f.temp, false, `${f.f} references a temporary object`);
    }
  });

  // ------------------------------------------------------------------ 4
  const beginRaw = (o, { manifest = { files: [{ name: "synthetic.json" }] }, options = {}, rows = 1, chunks = 1, mh = sha256hex(JSON.stringify([manifest, options])) } = {}) =>
    [`${lit(JSON.stringify(manifest))}::jsonb`, mh, rows, chunks, `${lit(JSON.stringify(options))}::jsonb`];
  const begin = (o, opts) => { const [m, mh, r, ch, op] = beginRaw(o, opts); return o.call("lde_import_begin", lit("spotify_extended"), lit("test-1"), m, lit(mh), r, ch, op); };
  const beginErr = (o, opts) => { const [m, mh, r, ch, op] = beginRaw(o, opts); return o.callError("lde_import_begin", lit("spotify_extended"), lit("test-1"), m, lit(mh), r, ch, op) || ""; };

  await t.test("server: private-session rows are refused unless the batch opted in", () => {
    const b = begin(o7, { options: { include_private: false }, rows: 2 });
    const rows = [row("p-ok"), row("p-priv", { private_session: true, track: "Secret" })];
    const err = o7.putError(b.batch_id, 0, rows);
    assert.match(err || "", /lde_private_session_not_allowed/);
    assert.doesNotMatch(err, /Secret/);
    assert.equal(o7.status(b.batch_id).rows_received, 0, "nothing from the chunk was stored");
    o7.rollbackAll(b.batch_id);
    const b2 = begin(o7, { options: { include_private: true }, manifest: { options: { includePrivate: true, keepCountry: false }, files: [{ name: "s.json" }] }, rows: 2 });
    assert.equal(o7.put(b2.batch_id, 0, rows).inserted, 2);
    o7.commit(b2.batch_id);
    const obs = o7.call("lde_export_page", lit("observations"), 0, 100).rows;
    assert.equal(obs.filter((x) => x.private_session).length, 1);
  });

  await t.test("server: rows may carry only whitelisted fields (no ip, user agent, username, account country)", () => {
    for (const extra of [{ ip_addr: "203.0.113.7" }, { user_agent_decrypted: "UA/1.0" }, { username: "someone" }, { conn_country: "GB" }, { platform_raw: "Android OS 14" }]) {
      const b = begin(o8, { mh: sha256hex(JSON.stringify(extra)) });
      const err = o8.putError(b.batch_id, 0, [row(`x-${Object.keys(extra)[0]}`, extra)]);
      assert.match(err || "", /lde_unexpected_fields/, JSON.stringify(extra));
      assert.ok(!err.includes(Object.values(extra)[0]), "the value is never echoed");
      assert.ok(!err.includes(Object.keys(extra)[0]), "the field name is never echoed");
      o8.rollbackAll(b.batch_id);
    }
    assert.equal(c.sql(`select count(*) from lde.observations where owner_id = ${lit(o8.sub)}`, { db }), "0");
  });

  await t.test("server: country is dropped unless the batch opted in", () => {
    const b = begin(o8, { mh: sha256hex("no-country"), rows: 1 });
    o8.put(b.batch_id, 0, [row("c-1", { country: "GB" })]);
    o8.commit(b.batch_id);
    const b2 = begin(o8, { mh: sha256hex("with-country"), rows: 1, options: { keep_country: true }, manifest: { options: { includePrivate: false, keepCountry: true } } });
    o8.put(b2.batch_id, 0, [row("c-2", { country: "GB" })]);
    o8.commit(b2.batch_id);
    const got = c.sql(`select json_object_agg(encode(record_key, 'hex'), country) from lde.observations where owner_id = ${lit(o8.sub)}`, { db, json: true });
    assert.deepEqual(Object.values(got).sort((x, y) => String(x).localeCompare(String(y))), ["GB", null]);
  });

  await t.test("server: options and manifest are closed shapes; declared choices must match the enforced options", () => {
    const bad = (opts, code) => assert.match(beginErr(o8, { mh: sha256hex(JSON.stringify(opts)), ...opts }), code, JSON.stringify(opts));
    bad({ options: { include_private: "yes" } }, /lde_bad_options/);
    bad({ options: { note: true } }, /lde_bad_options/);
    bad({ options: { ip_addr: "203.0.113.7" } }, /lde_bad_options/);
    bad({ manifest: { files: [], username: "someone" } }, /lde_bad_manifest/);
    bad({ manifest: { files: [{ name: "a.json", ip: "203.0.113.7" }] } }, /lde_bad_manifest/);
    bad({ manifest: { files: [{ name: "../../etc/passwd" }] } }, /lde_bad_manifest/);
    bad({ manifest: { files: [{ name: "a.json", sha256: "nothex" }] } }, /lde_bad_manifest/);
    bad({ manifest: { files: [{ name: "a.json", records: [{ track: "x" }] }] } }, /lde_bad_manifest/);
    bad({ manifest: { options: { includePrivate: true, extra: 1 } } }, /lde_bad_manifest/);
    bad({ manifest: { options: { includePrivate: true } }, options: { include_private: false } }, /lde_options_mismatch/);
    bad({ manifest: { options: { keepCountry: false } }, options: { keep_country: true } }, /lde_options_mismatch/);
    assert.equal(c.sql(`select count(*) from lde.import_batches where owner_id = ${lit(o8.sub)} and status = 'staging'`, { db }), "0");
  });

  // ------------------------------------------------------------------ 5
  await t.test("uncertainty: estimated starts carry no numeric bound, for any source", () => {
    const o = owner(c, db, ids[8]);
    o.importAll([
      row("u-end", { ts: "2024-05-01T10:00:00Z", ms_played: 200_000 }),
      row("u-off", { ts: "2024-05-01T11:00:00Z", ms_played: 200_000, offline: true }),
      row("u-null", { ts: "2024-05-01T12:00:00Z", ms_played: null }),
    ]);
    o.importAll([row("u-lfm", { ts: "2024-05-01T13:00:00Z", ts_basis: "start", ms_played: null, track: "u-lfm" })], { source: "lastfm_export" });
    o.rebuild();
    const obs = o.call("lde_export_page", lit("observations"), 0, 100).rows;
    assert.equal(obs.length, 4);
    for (const x of obs) assert.equal(x.start_uncert_s, undefined, `${x.ts_basis} has no stated bound`);
    const end = obs.find((x) => x.ms_played === 200_000 && !x.offline);
    assert.equal(Date.parse(end.ts) - Date.parse(end.start_est), 200_000, "the estimate itself is kept");
    const ls = o.call("lde_export_page", lit("listens"), 0, 100).rows;
    for (const l of ls) assert.equal(l.start_uncert_s, undefined);
    assert.equal(ls.filter((l) => l.flags & 16).length, 2, "end-basis starts are flagged as estimated");
    assert.equal(c.sql(`select count(*) from lde.observations where start_uncert_s is not null`, { db }), "0");
  });
});
