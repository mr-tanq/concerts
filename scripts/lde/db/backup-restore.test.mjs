// LDE.1a — tested restore: an encrypted backup of a (synthetic) database
// restores into an empty database with identical rows, functions, RLS and
// grants, and the relay keeps working on the restored copy.
//
// The target has Supabase-style default privileges (see the shim), which
// would widen grants on a naive pg_restore; the fingerprint compares the
// exact ACLs of every table, view, sequence and function.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const CLI = path.join(REPO_ROOT, "scripts/lde/backup/lde-backup.mjs");
const OWNER = "00000000-0000-4000-8000-0000000000b1";
const READ = "synthetic-read-secret-for-backup-test";
const PASS = "correct horse battery staple 42";

function cli(c, args, { db, pass = PASS, env = {} } = {}) {
  const url = `postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, PG_BIN: c.bin, LDE_DATABASE_URL: url, LDE_BACKUP_PASSPHRASE: pass, ...env },
  });
}

function fingerprint(c, db) {
  return c.sql(`select json_build_object(
    'functions', (select json_object_agg(n.nspname||'.'||p.proname, md5(p.prosrc)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private','lde')),
    'rls', (select json_object_agg(n.nspname||'.'||c.relname, c.relrowsecurity) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private','lde') and c.relkind='r'),
    'data', (select json_object_agg(t, h) from (
        select 'private.transport_devices' t, md5(string_agg(label||secret_hash||capability||coalesce(revoked_at::text,''), ',' order by label)) h from private.transport_devices
        union all select 'private.current_playback', md5(string_agg(device_id||sequence||state::text, ',')) from private.current_playback
        union all select 'public.concerts', md5(string_agg(id||title||status::text, ',' order by id)) from public.concerts) x),
    'execAnon', (select json_agg(p.proname order by p.proname) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and has_function_privilege('anon', p.oid, 'EXECUTE')),
    'execAuthenticated', (select json_agg(p.proname order by p.proname) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and has_function_privilege('authenticated', p.oid, 'EXECUTE')),
    'tableAcl', (select json_object_agg(n.nspname||'.'||c.relname, coalesce(c.relacl::text, 'default')) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private','lde') and c.relkind in ('r','v','S')),
    'functionAcl', (select json_object_agg(n.nspname||'.'||p.proname, coalesce(p.proacl::text, 'default')) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private','lde'))
  )`, { db, json: true });
}

test("LDE.1a encrypted backup and tested restore", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const outDir = mkdtempSync(path.join(process.env.LDE_PG_TMP || tmpdir(), "lde-bak-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const file = path.join(outDir, "synthetic.ldebak");

  const src = c.createDb("src");
  c.bootstrap(src);
  c.sql(`
    insert into auth.users(id) values (${lit(OWNER)});
    insert into private.transport_devices(label, secret_hash, capability, owner_id)
      values ('web', extensions.crypt(${lit(READ)}, extensions.gen_salt('bf', 4)), 'read', ${lit(OWNER)});
    insert into private.current_playback(owner_id, schema_version, device_id, sequence, state, captured_at)
      values (${lit(OWNER)}, 1, 'dev-a', 9, '{"track":"Synthetic"}', now());
    insert into public.concerts(owner_id, title, event_date)
      select ${lit(OWNER)}, 'Synthetic concert ' || g, date '2027-01-01' + g from generate_series(1, 500) g;`, { db: src });
  // Synthetic listening history in the vault (LDE.1b), with an active build.
  const vaultSrc = owner(c, src, OWNER);
  vaultSrc.importAll(Array.from({ length: 1200 }, (_, i) => row(`bak-${i}`, { ts: new Date(Date.parse("2024-01-01T00:00:00Z") + i * 3_600_000).toISOString(), track: `T${i % 40}` })));
  const srcBuild = vaultSrc.rebuild();

  await t.test("backup writes an encrypted file + manifest, mode 0600, outside the repo", () => {
    const r = cli(c, ["backup", "--out", file], { db: src });
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.ok, true);
    assert.ok(summary.rows >= 502);
    const blob = readFileSync(file);
    assert.equal(blob.subarray(0, 8).toString(), "LDEBAK01");
    assert.ok(!blob.includes(Buffer.from("Synthetic concert")), "payload must be encrypted");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!r.stdout.includes("Synthetic"), "stdout carries counts only");
  });

  await t.test("verify checks integrity", () => {
    const r = cli(c, ["verify", "--in", file], { db: src });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout).tableDataEntries >= 3);
  });

  await t.test("wrong passphrase and tampering are detected", () => {
    const wrong = cli(c, ["verify", "--in", file], { db: src, pass: "a different passphrase!!" });
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /decryption failed/);
    const tampered = path.join(outDir, "tampered.ldebak");
    const blob = Buffer.from(readFileSync(file));
    blob[blob.length - 40] ^= 0xff;
    writeFileSync(tampered, blob);
    const r = cli(c, ["verify", "--in", tampered], { db: src });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /decryption failed/);
  });

  await t.test("restore into an empty database reproduces everything", () => {
    const dst = c.createDb("dst");
    c.loadFile("supabase/tests/supabase_shim.sql", dst);
    c.sql(`insert into auth.users(id) values (${lit(OWNER)});`, { db: dst }); // restore prerequisite (see docs)
    const refused = cli(c, ["restore", "--in", file, "--confirm-database", "wrong"], { db: dst });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /confirm-database dst/);
    const r = cli(c, ["restore", "--in", file, "--confirm-database", "dst"], { db: dst });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fingerprint(c, dst), fingerprint(c, src));
    const read = c.as("anon", `select public.read_playback(${lit(READ)});`, { db: dst, json: true });
    assert.equal(read.present, true);
    assert.equal(read.sequence, 9);
    // The vault survives a restore: same active build, same content hash, still owner-only.
    const vault = owner(c, dst, OWNER).summary();
    assert.equal(vault.active_build.metrics.listens_hash, srcBuild.metrics.listens_hash);
    assert.equal(vault.needs_rebuild, false);
    assert.match(c.asError("anon", "select public.lde_summary();", { db: dst }) || "", /permission denied/);
  });

  await t.test("restore refuses a non-empty target unless explicitly allowed", () => {
    const r = cli(c, ["restore", "--in", file, "--confirm-database", "dst"], { db: "dst" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already contains tables/);
  });

  await t.test("privacy guards: never inside a repository, never against a remote DB in CI", () => {
    const inRepo = cli(c, ["backup", "--out", path.join(REPO_ROOT, "data", "x.ldebak")], { db: src });
    assert.notEqual(inRepo.status, 0);
    assert.match(inRepo.stderr, /inside a git working tree/);
    const remote = spawnSync(process.execPath, [CLI, "backup", "--out", path.join(outDir, "r.ldebak")], {
      encoding: "utf8",
      env: { ...process.env, CI: "true", LDE_DATABASE_URL: "postgresql://user@db.example.invalid:5432/postgres", LDE_BACKUP_PASSPHRASE: PASS },
    });
    assert.notEqual(remote.status, 0);
    assert.match(remote.stderr, /never run in CI/);
    const weak = cli(c, ["backup", "--out", path.join(outDir, "w.ldebak")], { db: src, pass: "short" });
    assert.notEqual(weak.status, 0);
    assert.match(weak.stderr, /at least 16/);
  });
});
