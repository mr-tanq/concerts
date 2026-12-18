// Vault read paths (20261218090000_lde_vault_read_paths.sql) on a real
// database: every owner read the app makes returns byte-identical jsonb
// before the migration, after it and after its rollback, for a packed
// (Deep Listening) owner and a row-layout owner side by side. The fixture
// puts long runs of exact ties (same plays, same measured time; only the
// name decides) across every limit the app asks for, more entities than
// the 500 cap, several years, months and sources. The weekly series read
// with larger pages rebuilds to the same artists, ranks and weeks. A new
// projection after the migration hashes the same as before it. Grants,
// owner isolation and the rollback's exact function bodies are checked.
// Synthetic histories only, throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, skipUnlessPostgres, lit, REPO_ROOT } from "./pg-harness.mjs";

const skip = skipUnlessPostgres();
const MIGRATION = "supabase/migrations/20261218090000_lde_vault_read_paths.sql";
const ROLLBACK = "supabase/ops/lde-vault-read-paths-rollback.sql";
const PACKED = "00000000-0000-4000-8000-0000000007a1";
const ROWS = "00000000-0000-4000-8000-0000000007a2";
const FNS = ["lde._proj_rank(bigint,lde.entity_agg[],integer,text)", "public.lde_weekly_artist_series(integer,integer)"];

function history(c, db, sub, deep) {
  const o = lit(sub);
  const tag = deep ? "p" : "r";
  c.sql(`
insert into auth.users(id) values (${o});
insert into lde.owner_state(owner_id) values (${o});
insert into lde.reviewed_matcher_config(owner_id, enabled, deep_enabled) values (${o}, true, ${deep});
select lde._auto_configure(${o}, true, 'Europe/Amsterdam', 0, 0, 0, 'ENABLE AUTOMATIC PROCESSING');
-- 640 artists (more than the 500 cap), three recordings each, two albums each.
insert into lde.artists(owner_id, display_name, norm_key)
  select ${o}, 'Tie Artist ' || lpad(i::text, 3, '0'), 'tie artist ' || lpad(i::text, 3, '0') from generate_series(1, 640) i;
insert into lde.recordings(owner_id, artist_id, title, norm_key, work_key)
  select ${o}, a.id, 'Song ' || t, 'song ' || t, 'song ' || t from lde.artists a, generate_series(1, 3) t where a.owner_id = ${o};
insert into lde.import_batches(owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
  rows_received, rows_inserted, status, committed_at, covered_from, covered_to)
values (${o}, 'lastfm_export', 'synthetic-ties', sha256('${tag}lf'::bytea), '{}', '{}', 1, 1, 1, 1, 'committed', now(), '2019-01-01T00:00:00Z', '2026-12-01T00:00:00Z'),
       (${o}, 'companion', 'synthetic-ties', sha256('${tag}co'::bytea), '{}', '{}', 1, 1, 1, 1, 'committed', now(), null, null);
insert into lde.coverage(owner_id, source_kind, batch_id, period, completeness, basis)
  select owner_id, source_kind, id, tstzrange(covered_from, covered_to, '[]'), 'unknown', 'observed_range'
  from lde.import_batches where owner_id = ${o} and covered_from is not null;
insert into lde.source_tracks(owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, recording_id)
  select ${o}, s.k, decode(md5('${tag}' || s.k::text || r.id), 'hex'), a.display_name, r.title,
         'Album ' || a.norm_key || ' ' || (r.norm_key = 'song 3')::int, r.id
  from lde.recordings r join lde.artists a on a.id = r.artist_id,
       (values ('lastfm_export'::lde.source_kind), ('companion')) s(k) where r.owner_id = ${o};
-- Plays: artist n gets a play count from a few tiers, so hundreds of
-- artists share exactly the same plays (and, from the Companion, exactly
-- the same measured time): only the name orders them.
--   tier: 1-4 lead (60-45 plays), 5-80 tie at 12, 81-400 tie at 5, 401-640 tie at 2.
insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
  select ${o}, b.id, 'companion', decode(md5('${tag}co' || a.n || ':' || k), 'hex'), st.id, 'music', t, 'start', t, 250000, null
  from (select substring(norm_key from '(\\d+)$')::int n, id from lde.artists where owner_id = ${o}) a
  cross join lateral generate_series(1, case when a.n <= 4 then 64 - 4 * a.n when a.n <= 80 then 12 when a.n <= 400 then 5 else 2 end) k
  cross join lateral (select timestamptz '2019-01-06 09:00:00+00' + ((a.n * 37 + k * 101) % 2900) * interval '1 day' + (k % 7) * interval '1 hour' t) tt
  join lde.recordings r on r.artist_id = a.id and r.norm_key = 'song ' || (1 + k % 3)
  join lde.source_tracks st on st.recording_id = r.id and st.source_kind = 'companion'
  cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'companion') b;
insert into lde.companion_observations(observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
  select x.id, ${o}, null, x.id, 1, x.start_est + x.ms_played * interval '1 millisecond', 60, 0, 0
  from lde.observations x where x.owner_id = ${o} and x.source_kind = 'companion';
-- Last.fm on top for the first 200 artists: plays without measured time.
insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played)
  select ${o}, b.id, 'lastfm_export', decode(md5('${tag}lf' || a.n || ':' || k), 'hex'), st.id, 'music', t, 'start', t, null
  from (select substring(norm_key from '(\\d+)$')::int n, id from lde.artists where owner_id = ${o}) a
  cross join lateral generate_series(1, case when a.n <= 200 then 3 else 0 end) k
  cross join lateral (select timestamptz '2020-03-01 18:30:00+00' + ((a.n * 53 + k * 17) % 2400) * interval '1 day' t) tt
  join lde.recordings r on r.artist_id = a.id and r.norm_key = 'song 1'
  join lde.source_tracks st on st.recording_id = r.id and st.source_kind = 'lastfm_export'
  cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'lastfm_export') b;
update lde.owner_state set needs_rebuild = true where owner_id = ${o};`, { db });
}

function drain(c, db, sub) {
  for (let i = 0; i < 5000; i++) {
    const u = c.sql(`select lde._auto_work(${lit(sub)})`, { db, json: true });
    if (!u.did) break;
    assert.notEqual(u.action, "failure", JSON.stringify(u));
  }
  return c.sql(`select r.metrics ->> 'projection_hash' from lde.proj_runs r join lde.owner_state s on s.owner_id = r.owner_id and s.active_build_id = r.build_id
    where r.owner_id = ${lit(sub)} and r.status = 'complete' order by r.id desc limit 1`, { db });
}

/** One lettered section of the operator's verification script. */
function verifySection(letter) {
  const text = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-vault-read-paths-verify.sql"), "utf8");
  const start = text.indexOf(`-- ${letter}. `);
  const next = text.slice(start + 4).search(/\n-- [A-Z]\. /);
  return next < 0 ? text.slice(start) : text.slice(start, start + 4 + next);
}

const call = (c, db, sub, fn, ...args) => c.as("authenticated", `select public.${fn}(${args.join(", ")});`, { db, sub });

function weekly(c, db, sub, limit) {
  const pages = [];
  let cursor = 0;
  for (let i = 0; i < 1000; i++) {
    const p = JSON.parse(call(c, db, sub, "lde_weekly_artist_series", cursor, limit));
    pages.push(p);
    if (p.next_cursor === null || p.next_cursor === undefined) break;
    cursor = p.next_cursor;
  }
  return pages;
}

/** Every read, as text exactly as PostgREST would send it. */
function reads(c, db, sub) {
  const out = {};
  const r = (name, fn, ...args) => { out[name] = call(c, db, sub, fn, ...args); };
  // The status reports live sizes on disk (not a read path): compare the rest.
  const status = JSON.parse(call(c, db, sub, "lde_projection_status"));
  delete status.capacity.database_bytes; delete status.capacity.database_mb;
  for (const run of status.runs || []) delete run.mb;
  out.status = JSON.stringify(status);
  r("stats all", "lde_stats", "'all'");
  r("stats year", "lde_stats", "'year'");
  r("coverage", "lde_coverage_report");
  for (const kind of ["artist", "track", "album"]) {
    for (const period of ["all", "2021", "2022-05", "2023-07-16"]) {
      for (const limit of [1, 3, 4, 5, 8, 12, 50, 80, 81, 200, 500, 600]) {
        for (const order of ["plays", "ms"]) r(`top ${kind} ${period} ${limit} ${order}`, "lde_top", lit(kind), lit(period), limit, lit(order));
      }
    }
  }
  for (const y of [2020, 2023]) r(`wrapped ${y}`, "lde_wrapped", y);
  for (const limit of [7, 50, 200, 500]) out[`weekly ${limit}`] = JSON.stringify(weekly(c, db, sub, limit));
  return out;
}

test("Vault read paths: identical reads before, after and after rollback; packed and row owners", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("vaultread");
  c.bootstrap(db, { upTo: "20261215090001_lde_deep_listening.sql" });
  history(c, db, PACKED, true);
  history(c, db, ROWS, false);
  const h = { [PACKED]: drain(c, db, PACKED), [ROWS]: drain(c, db, ROWS) };
  assert.ok(Number(c.sql(`select count(*) from lde.proj_blocks b join lde.proj_runs r on r.id = b.run_id where r.owner_id = ${lit(PACKED)}`, { db })) > 0, "packed owner");
  assert.equal(c.sql(`select count(*) from lde.proj_blocks b join lde.proj_runs r on r.id = b.run_id where r.owner_id = ${lit(ROWS)}`, { db }), "0", "row owner");

  // Same input set again, projected before the migration (for the hash comparison).
  const addPlays = (sub, seed) => c.sql(`
    insert into lde.import_batches(owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
      rows_received, rows_inserted, status, committed_at)
    values (${lit(sub)}, 'companion', 'synthetic-ties', sha256(${lit(seed + sub)}::bytea), '{}', '{}', 20, 1, 20, 20, 'committed', now());
    insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
      select ${lit(sub)}, (select max(id) from lde.import_batches where owner_id = ${lit(sub)}), 'companion', decode(md5(${lit(seed + sub)} || i), 'hex'), st.id, 'music',
             timestamptz '2026-11-20 10:00:00+00' + i * interval '7 minutes', 'start', timestamptz '2026-11-20 10:00:00+00' + i * interval '7 minutes', 250000, null
      from generate_series(1, 20) i
      join lde.artists a on a.owner_id = ${lit(sub)} and a.norm_key = 'tie artist ' || lpad((70 + i)::text, 3, '0')
      join lde.recordings r on r.artist_id = a.id and r.norm_key = 'song 2'
      join lde.source_tracks st on st.recording_id = r.id and st.source_kind = 'companion';
    insert into lde.companion_observations(observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
      select x.id, ${lit(sub)}, null, x.id, 1, x.start_est + x.ms_played * interval '1 millisecond', 60, 0, 0
      from lde.observations x where x.batch_id = (select max(id) from lde.import_batches where owner_id = ${lit(sub)});
    update lde.owner_state set needs_rebuild = true where owner_id = ${lit(sub)};`, { db });
  const undoPlays = (sub) => c.sql(`
    delete from lde.companion_observations where observation_id in (select id from lde.observations where batch_id = (select max(id) from lde.import_batches where owner_id = ${lit(sub)}));
    delete from lde.observations where batch_id = (select max(id) from lde.import_batches where owner_id = ${lit(sub)});
    delete from lde.import_batches where id = (select max(id) from lde.import_batches where owner_id = ${lit(sub)});
    update lde.owner_state set needs_rebuild = true where owner_id = ${lit(sub)};`, { db });
  const updated = {};
  for (const sub of [PACKED, ROWS]) {
    addPlays(sub, "update");
    updated[sub] = drain(c, db, sub);
    assert.notEqual(updated[sub], h[sub]);
    undoPlays(sub);
    assert.equal(drain(c, db, sub), h[sub], "restoring the input restores the projection");
  }

  const md5Before = FNS.map((f) => c.sql(`select md5(pg_get_functiondef('${f}'::regprocedure))`, { db }));
  const aclBefore = c.sql(`select string_agg(p.oid::regprocedure::text || '=' || coalesce(p.proacl::text, ''), ';' order by p.oid::regprocedure::text)
    from pg_proc p where p.oid in ('${FNS[0]}'::regprocedure, '${FNS[1]}'::regprocedure)`, { db });
  const before = { [PACKED]: reads(c, db, PACKED), [ROWS]: reads(c, db, ROWS) };

  // Ties really straddle the limits the app uses (same plays and ms, names decide).
  const top12 = JSON.parse(before[PACKED]["top artist all 12 plays"]).items;
  assert.equal(top12.length, 12);
  assert.ok(top12.slice(4).every((x) => x.plays === top12[4].plays && x.listening_ms_measured === top12[4].listening_ms_measured), "a tie group crosses rank 12");
  assert.equal(JSON.parse(before[PACKED]["top artist all 600 plays"]).items.length, 500, "the 500 cap applies");

  // The operator's preflight recognises these bodies as the production baseline,
  // and its digest of every read is taken now and compared after the migration.
  const preflight = c.sql(verifySection("A"), { db });
  assert.equal(preflight, "t|t|t", "the repository's bodies are the production baseline (md5 of 18 December)");
  const digestBefore = c.sql(verifySection("B"), { db });

  c.loadFile(MIGRATION, db);

  await t.test("operator verification: the digest of every read is unchanged; postflight checks pass", () => {
    assert.equal(c.sql(verifySection("B"), { db }), digestBefore);
    assert.match(digestBefore, /^t\n\d+\|\d+\|[0-9a-f]{32}$/);
    assert.equal(c.sql(verifySection("C"), { db }), "t|t|t|t|t|t");
  });

  await t.test("after the migration: every read is byte-identical, for both layouts", () => {
    for (const sub of [PACKED, ROWS]) {
      const after = reads(c, db, sub);
      for (const k of Object.keys(before[sub])) assert.equal(after[k], before[sub][k], `${sub === PACKED ? "packed" : "rows"}: ${k}`);
    }
  });

  await t.test("larger weekly pages: same artists, ranks and weeks; no page holds more weeks than before", () => {
    for (const sub of [PACKED, ROWS]) {
      const old = JSON.parse(before[sub]["weekly 500"]);
      const big = weekly(c, db, sub, 2000);
      assert.ok(big.length <= old.length);
      assert.deepEqual(big.flatMap((p) => p.artists), old.flatMap((p) => p.artists));
      for (const p of big) {
        assert.equal(p.first_week, old[0].first_week);
        assert.equal(p.last_week, old[0].last_week);
        assert.ok(p.pairs <= p.max_pairs || p.returned === 1);
        assert.equal(p.limit, 2000);
      }
      const capped = JSON.parse(call(c, db, sub, "lde_weekly_artist_series", 0, 999999));
      assert.equal(capped.limit, 2000, "the new cap");
    }
  });

  await t.test("owner-only: grants unchanged, no API role reaches the helper, owners see only their own vault", () => {
    const aclAfter = c.sql(`select string_agg(p.oid::regprocedure::text || '=' || coalesce(p.proacl::text, ''), ';' order by p.oid::regprocedure::text)
      from pg_proc p where p.oid in ('${FNS[0]}'::regprocedure, '${FNS[1]}'::regprocedure)`, { db });
    assert.equal(aclAfter, aclBefore);
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal(c.sql(`select has_function_privilege('${role}', '${FNS[0]}', 'execute')`, { db }), "f", role);
    }
    assert.equal(c.sql(`select has_function_privilege('anon', '${FNS[1]}', 'execute')`, { db }), "f");
    assert.match(c.asError("anon", "select public.lde_weekly_artist_series(0, 10);", { db }) || "", /permission denied/);
    const stranger = "00000000-0000-4000-8000-0000000007a9";
    c.sql(`insert into auth.users(id) values (${lit(stranger)})`, { db });
    assert.match(c.asError("authenticated", "select public.lde_weekly_artist_series(0, 10);", { db, sub: stranger }) || "", /lde_projection_not_ready/);
    assert.match(c.asError("authenticated", "select public.lde_top('artist', 'all', 10);", { db, sub: stranger }) || "", /lde_projection_not_ready/);
  });

  await t.test("rollback: the previous bodies byte for byte, the same reads", () => {
    c.loadFile(ROLLBACK, db);
    assert.deepEqual(FNS.map((f) => c.sql(`select md5(pg_get_functiondef('${f}'::regprocedure))`, { db })), md5Before);
    for (const sub of [PACKED, ROWS]) {
      const back = reads(c, db, sub);
      for (const k of Object.keys(before[sub])) assert.equal(back[k], before[sub][k], k);
    }
  });

  await t.test("re-applied after the rollback, it applies cleanly", () => {
    c.loadFile(MIGRATION, db);
    for (const sub of [PACKED, ROWS]) {
      const again = reads(c, db, sub);
      for (const k of Object.keys(before[sub])) assert.equal(again[k], before[sub][k], k);
    }
  });

  await t.test("a projection made after the migration hashes the same as the same input before it", () => {
    for (const sub of [PACKED, ROWS]) {
      addPlays(sub, "update");
      assert.equal(drain(c, db, sub), updated[sub]);
      undoPlays(sub);
      assert.equal(drain(c, db, sub), h[sub]);
    }
  });

  await t.test("a deployed body it does not recognise is refused, changing nothing", () => {
    c.sql(`create or replace function public.lde_weekly_artist_series(p_cursor integer default 0, p_limit integer default 200) returns jsonb
      language sql security definer set search_path = pg_catalog, pg_temp as $$ select '{}'::jsonb $$;`, { db });
    assert.match(c.sqlError(readFileSync(path.join(REPO_ROOT, MIGRATION), "utf8"), { db }) || "", /lde_reader_baseline_mismatch/);
  });
});

