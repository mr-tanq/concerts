// Backup/restore across PostgreSQL major versions, as used in practice: the
// owner's client tools are newer (PostgreSQL 18) than the production server
// (17.6). A synthetic database on a 17 server is backed up with the 18
// client, verified, and restored with the 18 client into an empty 17 server
// database; everything must come back identical, and the deployment
// verification must pass on the restored copy.
//
// Needs two sets of binaries, given by environment variables (set in CI by the
// `postgres-17-18` job of lde-tests.yml):
//   LDE_XV_SERVER_BIN  server binaries of the production major (17)
//   LDE_XV_CLIENT_BIN  client binaries of the owner's major (18)
// Skipped when they are not set, unless LDE_REQUIRE_XV=1.
//
// Synthetic secrets, ids and rows only.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cluster, REPO_ROOT, listMigrations, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";
import { OWNER, WRITE, READ, seedRelay } from "./relay-scenario.mjs";

const SERVER = process.env.LDE_XV_SERVER_BIN || "";
const CLIENT = process.env.LDE_XV_CLIENT_BIN || "";
const available = SERVER && CLIENT && existsSync(path.join(SERVER, "initdb")) && existsSync(path.join(CLIENT, "pg_dump"));
if (!available && process.env.LDE_REQUIRE_XV === "1") throw new Error("LDE_REQUIRE_XV=1 but LDE_XV_SERVER_BIN / LDE_XV_CLIENT_BIN are missing");
const skip = available ? false : "set LDE_XV_SERVER_BIN and LDE_XV_CLIENT_BIN to run the cross-version test";

const CLI = path.join(REPO_ROOT, "scripts/lde/backup/lde-backup.mjs");
const VERIFY = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-deploy-verify.sql"), "utf8");
const PASS = "synthetic cross-version passphrase 18-to-17";
const major = (binDir, tool) => Number(execFileSync(path.join(binDir, tool), ["--version"], { encoding: "utf8" }).match(/(\d+)\.\d+/)[1]);

function cli(c, args, { db, clientBin = CLIENT } = {}) {
  const url = `postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, PG_BIN: clientBin, LDE_DATABASE_URL: url, LDE_BACKUP_PASSPHRASE: PASS },
  });
}

/** Everything a restore must reproduce: bodies and ACLs of functions, ACLs and RLS of relations, row contents. */
function fingerprint(c, db) {
  return c.sql(`select json_build_object(
    'functions', (select json_object_agg(n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
        md5(p.prosrc)||'|'||coalesce(p.proacl::text,'default')||'|'||p.prosecdef||'|'||coalesce(array_to_string(p.proconfig,','),''))
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private','lde')),
    'relations', (select json_object_agg(n.nspname||'.'||c.relname, c.relkind::text||'|'||c.relrowsecurity||'|'||coalesce(c.relacl::text,'default'))
      from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private','lde') and c.relkind in ('r','p','v','S','i')),
    'policies', (select json_agg(x order by x) from (select schemaname||'.'||tablename||'.'||policyname||'|'||cmd||'|'||coalesce(qual,'')||'|'||coalesce(with_check,'') as x from pg_policies where schemaname in ('public','private','lde')) y),
    'data', json_build_object(
      'transport_devices', (select md5(string_agg(label||secret_hash||capability||coalesce(revoked_at::text,''), ',' order by label)) from private.transport_devices),
      'current_playback', (select md5(string_agg(device_id||sequence||state::text, ',')) from private.current_playback),
      'ambient_control', (select count(*) from private.ambient_control))
  )`, { db, json: true });
}

function verifyRows(c, db) {
  return Object.fromEntries(c.sql(`begin read only;\n${VERIFY}\ncommit;`, { db }).split("\n")
    .map((l) => { const [k, ok, ...d] = l.split("|"); return [k, { ok: ok === "t", detail: d.join("|") }]; }));
}

/** An empty restore target on the 17 server: Supabase roles and the owner's auth user (restore prerequisites). */
function target(c, name) {
  const db = c.createDb(name);
  c.loadFile("supabase/tests/supabase_shim.sql", db);
  c.sql(`insert into auth.users(id, email) values (${lit(OWNER)}, 'owner@example.invalid');`, { db });
  return db;
}

test("PostgreSQL 18 client -> 17 server: encrypted backup and restore", { skip }, async (t) => {
  const c = new Cluster({ bin: SERVER });
  t.after(() => c.stop());
  const outDir = mkdtempSync(path.join(process.env.LDE_PG_TMP || tmpdir(), "lde-xv-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  await t.test("versions: the server is older than the client, as in production", () => {
    const server = Number(c.sql("select current_setting('server_version_num')")) / 10000 | 0;
    const client = major(CLIENT, "pg_dump");
    assert.ok(client > server, `client ${client} must be newer than server ${server}`);
    assert.equal(major(CLIENT, "pg_restore"), client);
    assert.equal(major(CLIENT, "psql"), client);
    t.diagnostic(`server ${c.sql("select current_setting('server_version')")}, client ${client}`);
  });

  // Production-shaped: before any LDE migration, private + public only,
  // 4 relay devices, 1 current playback, 1 ambient control row, 4 empty legacy tables.
  const prod = c.createDb("prod");
  c.bootstrap(prod, { migrations: false });
  seedRelay(c, prod);
  c.sql(`insert into private.transport_devices(label, secret_hash, capability, owner_id)
    values ('tablet', extensions.crypt('synthetic-fourth-secret-000000000', extensions.gen_salt('bf', 4)), 'read', ${lit(OWNER)});`, { db: prod });
  c.as("anon", `select public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 3, '{"track":"Synthetic"}'::jsonb, now());`, { db: prod });
  c.as("anon", `select public.set_ambient_control(${lit(READ)}, true);`, { db: prod });
  const file = path.join(outDir, "prod-shaped.ldebak");

  await t.test("backup with the newer client: same shape as the owner's real backup", () => {
    const r = cli(c, ["backup", "--out", file], { db: prod });
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(readFileSync(`${file}.manifest.json`, "utf8"));
    assert.deepEqual([...m.schemas].sort(), ["private", "public"]);
    assert.equal(m.pgDumpMajor, major(CLIENT, "pg_dump"));
    assert.equal(Number(m.serverVersion.split(".")[0]), Number(c.sql("select current_setting('server_version_num')")) / 10000 | 0);
    assert.equal(Object.keys(m.tableRowCounts).length, 7, "7 tables");
    assert.equal(Object.values(m.tableRowCounts).reduce((a, b) => a + Number(b), 0), 6, "6 rows (4 + 1 + 1)");
    assert.equal(m.tableRowCounts["private.transport_devices"], 4);
    const v = cli(c, ["verify", "--in", file], { db: prod });
    assert.equal(v.status, 0, v.stderr);
    assert.equal(JSON.parse(v.stdout).manifest, true);
  });

  await t.test("restore with the newer client into an empty older server: identical, relay works, verification passes", () => {
    const dst = target(c, "restored");
    const r = cli(c, ["restore", "--in", file, "--confirm-database", "restored"], { db: dst });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fingerprint(c, dst), fingerprint(c, prod));
    const read = c.as("anon", `select public.read_playback(${lit(READ)});`, { db: dst, json: true });
    assert.equal(read.present, true);
    assert.equal(read.sequence, 3);
    assert.equal(c.as("anon", `select public.read_ambient_control_status(${lit(READ)});`, { db: dst, json: true }).ok, true);
    const rows = verifyRows(c, dst);
    assert.deepEqual(Object.entries(rows).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.detail}`), []);
    assert.equal(rows.stage.detail, "baseline");
  });

  await t.test("an older pg_restore refuses the newer archive with a clear message", () => {
    const dst = target(c, "old_client");
    const r = cli(c, ["restore", "--in", file, "--confirm-database", "old_client"], { db: dst, clientBin: SERVER });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot read this backup \(written by pg_dump \d+\); use PostgreSQL \d+ or newer client tools/);
    assert.equal(c.sql("select count(*) from pg_tables where schemaname = 'private'", { db: dst }), "0", "nothing restored");
  });

  await t.test("after deployment: a vault with an active build round-trips 18 -> 17 too", () => {
    const db = c.createDb("deployed");
    c.bootstrap(db, { migrations: false });
    for (const m of listMigrations()) c.loadFile(m, db);
    seedRelay(c, db);
    const v = owner(c, db, OWNER);
    v.importAll(Array.from({ length: 600 }, (_, i) => row(`xv-${i}`, { ts: new Date(Date.parse("2024-03-01T00:00:00Z") + i * 3_600_000).toISOString(), track: `T${i % 25}` })));
    const build = v.rebuild();
    const f = path.join(outDir, "deployed.ldebak");
    const b = cli(c, ["backup", "--out", f], { db });
    assert.equal(b.status, 0, b.stderr);
    assert.deepEqual([...JSON.parse(readFileSync(`${f}.manifest.json`, "utf8")).schemas].sort(), ["lde", "private", "public"]);
    const dst = target(c, "deployed_restored");
    const r = cli(c, ["restore", "--in", f, "--confirm-database", "deployed_restored"], { db: dst });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fingerprint(c, dst), fingerprint(c, db));
    const restored = owner(c, dst, OWNER).summary();
    assert.equal(restored.active_build.metrics.listens_hash, build.metrics.listens_hash);
    const rows = verifyRows(c, dst);
    assert.deepEqual(Object.entries(rows).filter(([, x]) => !x.ok).map(([k, x]) => `${k}: ${x.detail}`), []);
    assert.equal(rows.stage.detail, "lm2t", "every prepared migration is bootstrapped, the LM 2.0 tracks read included");
    assert.match(rows.lde4b_ingestion_disabled.detail, /ingestion on: 0, active devices: 0, pairing codes: 0/);
  });
});
