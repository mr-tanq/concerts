#!/usr/bin/env node
// lde-backup.mjs — private, encrypted backup / verify / restore for the
// Listening Mirror database (Supabase Free has no dashboard backups).
//
//   backup  --out <file>   [--schemas private,public,lde]
//   verify  --in  <file>
//   restore --in  <file>   --confirm-database <name> [--allow-existing]
//
// Connection strings and the passphrase come ONLY from the environment, never
// from argv (argv is visible in process listings and shell history):
//   LDE_DATABASE_URL         source for `backup`, target for `restore`
//   LDE_BACKUP_PASSPHRASE    >= 16 characters; never stored anywhere
//
// Privacy rules enforced here:
//   * refuses to write or read a backup inside any git working tree
//     (a backup must never be committed by accident);
//   * refuses to talk to a non-local database when CI=true (backups of real
//     data never run in GitHub Actions; CI only round-trips synthetic data
//     through a Unix-socket test cluster);
//   * output files are created with mode 0600;
//   * logs print counts, sizes and hashes only — tool errors are reduced to
//     their first line with any COPY/row CONTEXT removed.
//
// Format: "LDEBAK01" | salt(16) | iv(12) | AES-256-GCM(pg_dump -Fc) | tag(16)
// Key: scrypt(passphrase, salt, N=2^15, r=8, p=1). A sibling
// <file>.manifest.json records sizes, sha256 and per-table row counts.

import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MAGIC = Buffer.from("LDEBAK01");
const DEFAULT_SCHEMAS = ["private", "public", "lde"];

export function fail(message, code = 2, category) {
  const err = new Error(message);
  err.exitCode = code;
  if (category) err.category = category;
  throw err;
}

export function insideGitWorktree(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function isLocalSocketUrl(url) {
  try {
    const u = new URL(url);
    const host = u.searchParams.get("host") || u.hostname;
    return !host || host.startsWith("/");
  } catch {
    return false;
  }
}

function redact(stderr) {
  const first = String(stderr || "").split("\n").find((l) => l.trim() && !/^(CONTEXT|DETAIL|LINE \d+)/.test(l.trim())) || "unknown error";
  return first.replace(/postgres(ql)?:\/\/\S+/g, "<url>").slice(0, 200);
}

function bin(name) {
  return process.env.PG_BIN ? path.join(process.env.PG_BIN, name) : name;
}

function run(tool, args, { input, env } = {}) {
  const r = spawnSync(bin(tool), args, { input, env: { ...process.env, ...env }, maxBuffer: 2 * 1024 ** 3 });
  if (r.error) fail(`${tool} not runnable: ${r.error.code || r.error.message}`);
  if (r.status !== 0) {
    // Keep an allowlisted category even when the first line is a warning.
    const msg = String(r.stderr);
    const category = /role .* does not exist/i.test(msg) ? "missing_role"
      : /violates foreign key/i.test(msg) ? "foreign_key"
      : /extension .* is not available/i.test(msg) ? "missing_extension"
      : /schema .* does not exist/i.test(msg) ? "missing_schema"
      : /function .* does not exist/i.test(msg) ? "missing_function"
      : /permission denied/i.test(msg) ? "access_denied"
      : /no space left/i.test(msg) ? "storage_full" : "client_failed";
    fail(`${tool} failed: ${redact(r.stderr)}`, 2, category);
  }
  return r.stdout;
}

function psqlJson(url, sql) {
  const out = run("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", url], { input: sql }).toString().trim();
  return out ? JSON.parse(out) : null;
}

function majorOf(versionText) {
  const m = String(versionText).match(/(\d+)(?:\.\d+)?/);
  return m ? Number(m[1]) : NaN;
}

export function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

export function encrypt(plain, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, cipher.getAuthTag()]);
}

export function decrypt(blob, passphrase) {
  if (blob.length < MAGIC.length + 16 + 12 + 16 || !blob.subarray(0, 8).equals(MAGIC)) fail("not an LDE backup file");
  const salt = blob.subarray(8, 24);
  const iv = blob.subarray(24, 36);
  const tag = blob.subarray(blob.length - 16);
  const body = blob.subarray(36, blob.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    fail("decryption failed: wrong passphrase or the file was modified");
  }
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * A custom-format archive can only be read by a pg_restore at least as new as
 * the pg_dump that wrote it (e.g. an archive from a PostgreSQL 18 client,
 * taken of the 17.6 production server, needs pg_restore 18 or newer, whatever
 * the target server's version). Fail early with a clear message.
 */
function requireRestoreClient(manifest) {
  const restoreMajor = majorOf(run("pg_restore", ["--version"]).toString().replace(/^\D+/, ""));
  if (manifest && Number.isFinite(manifest.pgDumpMajor) && !(restoreMajor >= manifest.pgDumpMajor))
    fail(`pg_restore ${restoreMajor} cannot read this backup (written by pg_dump ${manifest.pgDumpMajor}); use PostgreSQL ${manifest.pgDumpMajor} or newer client tools`);
  return restoreMajor;
}

/**
 * Archive entries never replayed by restore. STATISTICS DATA (PostgreSQL 18+
 * clients, when present) calls pg_restore_relation_stats(), which a 17 server
 * does not have; planner statistics are rebuilt by ANALYZE/autovacuum anyway.
 */
export const SKIPPED_RESTORE_ENTRY = /^\d+; \d+ \d+ STATISTICS DATA /;

function requirePassphrase() {
  const p = process.env.LDE_BACKUP_PASSPHRASE || "";
  if (p.length < 16) fail("LDE_BACKUP_PASSPHRASE must be set and at least 16 characters");
  return p;
}

function requireUrl() {
  const url = process.env.LDE_DATABASE_URL || "";
  if (!url) fail("LDE_DATABASE_URL must be set (owner's own connection string; never commit it)");
  if (process.env.CI === "true" && !isLocalSocketUrl(url))
    fail("refusing: backups of real databases never run in CI");
  return url;
}

function guardPath(file, what) {
  if (!file) fail(`--${what} is required`);
  const repo = insideGitWorktree(file);
  if (repo) fail(`refusing: ${what} path is inside a git working tree (${path.basename(repo)}); keep backups outside any repository`);
}

function tableCounts(url, schemas) {
  return psqlJson(url, `
    select coalesce(json_object_agg(t.k, t.n), '{}') from (
      select format('%I.%I', schemaname, relname) as k,
             (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, relname), false, true, '')))[1]::text::bigint as n
      from pg_stat_user_tables where schemaname = any(${pgArray(schemas)})
      order by 1) t;`);
}

function pgArray(items) {
  return `array[${items.map((s) => `'${s.replace(/'/g, "''")}'`).join(",")}]::text[]`;
}

export function backup({ out, schemas = DEFAULT_SCHEMAS }) {
  guardPath(out, "out");
  const url = requireUrl();
  const passphrase = requirePassphrase();
  const server = psqlJson(url, `select json_build_object('v', current_setting('server_version'), 'db', current_database(),
      'schemas', (select coalesce(json_agg(nspname), '[]') from pg_namespace where nspname = any(${pgArray(schemas)})))`);
  const dumpMajor = majorOf(run("pg_dump", ["--version"]).toString().replace(/^\D+/, ""));
  if (!(dumpMajor >= majorOf(server.v))) fail(`pg_dump ${dumpMajor} is older than the server (${server.v}); install a matching client`);
  const present = server.schemas;
  if (!present.length) fail("none of the requested schemas exist");
  const args = ["-Fc", "--no-owner", "-d", url, ...present.flatMap((s) => ["-n", s])];
  const dump = run("pg_dump", args);
  const counts = tableCounts(url, present);
  const blob = encrypt(dump, passphrase);
  writeFileSync(out, blob, { mode: 0o600 });
  const manifest = {
    format: "LDEBAK01", createdAt: new Date().toISOString(), database: server.db, serverVersion: server.v,
    pgDumpMajor: dumpMajor, schemas: present, dumpBytes: dump.length, fileBytes: blob.length,
    fileSha256: sha256(blob), tableRowCounts: counts,
  };
  writeFileSync(`${out}.manifest.json`, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  return manifest;
}

export function verify({ input }) {
  guardPath(input, "in");
  const blob = readFileSync(input);
  const dump = decrypt(blob, requirePassphrase());
  const manifestFile = `${input}.manifest.json`;
  const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : null;
  requireRestoreClient(manifest);
  // pg_restore needs a seekable file for custom-format archives (reading a
  // pipe can stop early with EPIPE). Private 0700 temp dir, removed after.
  const work = mkdtempSync(path.join(process.env.LDE_BACKUP_TMP || tmpdir(), "lde-verify-"));
  let listing;
  try {
    const archive = path.join(work, "archive.dump");
    writeFileSync(archive, dump, { mode: 0o600 });
    listing = run("pg_restore", ["--list", archive]).toString();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const tables = listing.split("\n").filter((l) => / TABLE DATA /.test(l)).length;
  if (manifest && manifest.fileSha256 !== sha256(blob)) fail("file hash does not match its manifest");
  return { ok: true, dumpBytes: dump.length, tableDataEntries: tables, manifest: Boolean(manifest) };
}

export function restore({ input, confirmDatabase, allowExisting = false, progress = () => {} }) {
  guardPath(input, "in");
  const url = requireUrl();
  progress("restore_decrypt");
  const blob = readFileSync(input);
  const dump = decrypt(blob, requirePassphrase());
  const manifestFile = `${input}.manifest.json`;
  const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : null;
  if (manifest && manifest.fileSha256 !== sha256(blob)) fail("file hash does not match its manifest");
  progress("restore_client");
  requireRestoreClient(manifest);
  progress("restore_target");
  const target = psqlJson(url, `select json_build_object('db', current_database(),
      'busy', (select coalesce(json_agg(distinct schemaname), '[]') from pg_tables where schemaname = any(${pgArray(manifest?.schemas || DEFAULT_SCHEMAS)}) and schemaname <> 'public'),
      'publicTables', (select count(*) from pg_tables where schemaname = 'public'))`);
  if (confirmDatabase !== target.db) fail(`refusing: pass --confirm-database ${target.db} to restore into that database`);
  if (!allowExisting && (target.busy.length || target.publicTables > 0))
    fail(`refusing: target already contains tables in ${[...target.busy, target.publicTables ? "public" : null].filter(Boolean).join(", ")}; restore into an empty database or pass --allow-existing`);
  // The decrypted archive touches disk only inside a private 0700 temp dir
  // and is removed in `finally`. Schemas that already exist in every target
  // (public, created by Supabase) are filtered out of the restore list.
  //
  // Privileges: Supabase's default privileges grant ALL/EXECUTE to anon,
  // authenticated and service_role on every object `postgres` creates in
  // public. pg_dump records ACLs relative to the built-in default, so a plain
  // pg_restore would silently WIDEN access (e.g. make the relay RPCs callable
  // by `authenticated`). The restore therefore runs as one transaction:
  //   1. every non-ACL entry,
  //   2. revoke what default privileges just granted to the API roles on the
  //      restored (non-extension) objects,
  //   3. replay the archive's own ACL entries,
  // so the target ends with exactly the source's grants.
  const schemas = manifest?.schemas || DEFAULT_SCHEMAS;
  const work = mkdtempSync(path.join(process.env.LDE_BACKUP_TMP || tmpdir(), "lde-restore-"));
  try {
    const archive = path.join(work, "archive.dump");
    writeFileSync(archive, dump, { mode: 0o600 });
    progress("restore_toc");
    const listing = run("pg_restore", ["--list", archive]).toString().split("\n")
      .filter((line) => !/^\d+; \d+ \d+ (SCHEMA|COMMENT|ACL) - (SCHEMA )?public\b/.test(line))
      .filter((line) => !SKIPPED_RESTORE_ENTRY.test(line));
    const isAcl = (line) => /^\d+; \d+ \d+ (ACL|DEFAULT ACL) /.test(line);
    const write = (name, lines) => { const f = path.join(work, name); writeFileSync(f, lines.join("\n"), { mode: 0o600 }); return f; };
    const mainList = write("main.list", listing.filter((l) => !isAcl(l)));
    const aclList = write("acl.list", listing.filter((l) => /^\s*;/.test(l) || isAcl(l)));
    const common = ["--no-owner", "-f"];
    const mainSql = path.join(work, "main.sql");
    progress("restore_schema_data");
    run("pg_restore", [...common, mainSql, "-L", mainList, ...(allowExisting ? ["--clean", "--if-exists"] : []), archive]);
    const aclSql = path.join(work, "acl.sql");
    progress("restore_acl");
    run("pg_restore", [...common, aclSql, "-L", aclList, archive]);
    const resetSql = write("reset.sql", [resetPrivilegesSql(schemas)]);
    progress("restore_transaction");
    run("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", url,
      "-f", mainSql, "-f", resetSql, "-f", aclSql], { env: { PGOPTIONS: "-c client_min_messages=warning" } });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  progress("restore_counts");
  const counts = tableCounts(url, schemas);
  const mismatches = manifest ? Object.entries(manifest.tableRowCounts).filter(([k, n]) => counts[k] !== n).map(([k]) => k) : [];
  if (mismatches.length) fail(`row counts differ after restore for ${mismatches.length} table(s): ${mismatches.join(", ")}`);
  return { ok: true, database: target.db, tables: Object.keys(counts).length, rows: Object.values(counts).reduce((a, b) => a + Number(b), 0) };
}

/**
 * Revoke from the API roles whatever the target's default privileges granted
 * while the archive's objects were being created. Extension members are left
 * alone. The archive's ACL entries are replayed afterwards.
 */
export function resetPrivilegesSql(schemas) {
  return `do $reset$
declare r record; roles text;
begin
  select string_agg(quote_ident(rolname), ', ') into roles from pg_roles where rolname in ('anon','authenticated','service_role');
  if roles is null then return; end if;
  for r in
    select format('%s %s', case when c.relkind = 'S' then 'sequence' else 'table' end, c.oid::regclass) as obj
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any(${pgArray(schemas)}) and c.relkind in ('r','p','v','m','f','S')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
    union all
    select format('%s %s', case p.prokind when 'p' then 'procedure' else 'function' end, p.oid::regprocedure)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = any(${pgArray(schemas)}) and p.prokind in ('f','p','w')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on %s from %s', r.obj, roles);
  end loop;
end
$reset$;`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--out") opts.out = rest[++i];
    else if (a === "--in") opts.input = rest[++i];
    else if (a === "--schemas") opts.schemas = rest[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--confirm-database") opts.confirmDatabase = rest[++i];
    else if (a === "--allow-existing") opts.allowExisting = true;
    else fail(`unknown argument ${a}`);
  }
  return opts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const fn = { backup, verify, restore }[opts.command];
    if (!fn) fail("usage: lde-backup.mjs backup --out <file> | verify --in <file> | restore --in <file> --confirm-database <name>");
    const result = fn(opts);
    const summary = opts.command === "backup"
      ? { ok: true, schemas: result.schemas, tables: Object.keys(result.tableRowCounts).length,
          rows: Object.values(result.tableRowCounts).reduce((a, b) => a + Number(b), 0), fileBytes: result.fileBytes, fileSha256: result.fileSha256 }
      : result;
    process.stdout.write(JSON.stringify(summary) + "\n");
  } catch (e) {
    process.stderr.write(`lde-backup: ${e.exitCode ? e.message : redact(e.message)}\n`);
    process.exit(e.exitCode || 1);
  }
}

export { statSync };
