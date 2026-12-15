// pg-harness.mjs — throwaway PostgreSQL clusters for LDE database tests.
//
// Every test file starts its own cluster in a fresh temp directory, talks to
// it over a Unix socket only (listen_addresses=''), and deletes it at the
// end. Nothing here can reach a remote database: there is no host/port/URL
// option at all. Data used by tests is synthetic.
//
// Requirements: PostgreSQL server binaries (initdb, pg_ctl, psql). Found via
// $PG_BIN, then the newest /usr/lib/postgresql/<v>/bin, then `pg_config
// --bindir`. initdb refuses to run as root, so run the suite as a normal user.
// When binaries are missing the tests SKIP, unless LDE_REQUIRE_PG=1 (set in
// CI), in which case they fail.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(new URL(".", import.meta.url).pathname, "../../..");

export function findPgBin() {
  if (process.env.PG_BIN && existsSync(path.join(process.env.PG_BIN, "initdb"))) return process.env.PG_BIN;
  const base = "/usr/lib/postgresql";
  if (existsSync(base)) {
    const versions = readdirSync(base).filter((v) => /^\d+$/.test(v)).sort((a, b) => Number(b) - Number(a));
    for (const v of versions) {
      const bin = path.join(base, v, "bin");
      if (existsSync(path.join(bin, "initdb"))) return bin;
    }
  }
  const r = spawnSync("pg_config", ["--bindir"], { encoding: "utf8" });
  if (r.status === 0 && existsSync(path.join(r.stdout.trim(), "initdb"))) return r.stdout.trim();
  return null;
}

/** Why the DB suite cannot run here, or null when it can. */
export function unavailableReason() {
  if (typeof process.getuid === "function" && process.getuid() === 0)
    return "running as root (initdb refuses); run the suite as an unprivileged user";
  if (!findPgBin()) return "PostgreSQL server binaries not found (set PG_BIN)";
  return null;
}

/** Use as the `skip` option of node:test; fails hard in CI when unavailable. */
export function skipUnlessPostgres() {
  const reason = unavailableReason();
  if (reason && process.env.LDE_REQUIRE_PG === "1") throw new Error(`LDE_REQUIRE_PG=1 but ${reason}`);
  return reason || false;
}

export class Cluster {
  /** [bin]: server binaries to use instead of findPgBin() (e.g. a specific major version). */
  constructor({ bin = null, progress = () => {}, initTimeoutMs = 120000 } = {}) {
    this.bin = bin || findPgBin();
    this.dir = mkdtempSync(path.join(process.env.LDE_PG_TMP || tmpdir(), "lde-pg-"));
    this.data = path.join(this.dir, "data");
    this.port = "5432"; // only names the socket file inside our private dir
    let starting = false;
    try {
      // No inherited output pipes. A wedged initdb may have forked a
      // bootstrap server which would otherwise keep those pipes open.
      progress("initdb");
      const init = spawnSync(path.join(this.bin, "initdb"),
        ["-D", this.data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--no-locale", "-N"],
        { detached: true, stdio: "ignore", timeout: initTimeoutMs, killSignal: "SIGKILL" });
      if (init.status !== 0) {
        if (init.pid > 0) {
          try { process.kill(-init.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
        }
        throw init.error || new Error("initdb failed");
      }
      progress("server_start");
      starting = true;
      execFileSync(path.join(this.bin, "pg_ctl"),
        ["-D", this.data, "-w", "-t", "60", "-l", path.join(this.dir, "log"), "-o",
          `-p ${this.port} -k ${this.dir} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
          "start"], { stdio: "ignore", timeout: 70000, killSignal: "SIGKILL" });
    } catch (error) {
      // A killed bootstrap can leave a stale PID file before pg_ctl
      // has ever run. Never send a stop command to that PID.
      if (starting) this.stop();
      else rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
      throw error;
    }
  }

  /** Run SQL as the superuser (postgres). Returns trimmed stdout (-At). */
  sql(sql, { db = "postgres", json = false, timeout = 0 } = {}) {
    const out = execFileSync(path.join(this.bin, "psql"),
      ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", this.dir, "-p", this.port, "-U", "postgres", "-d", db],
      { input: sql, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
    const text = out.trim();
    return json ? (text ? JSON.parse(text) : null) : text;
  }

  /** Run SQL and return the error message instead of throwing (null on success). */
  sqlError(sql, opts) {
    try { this.sql(sql, opts); return null; } catch (e) { return String(e.stderr || e.message); }
  }

  /**
   * Run SQL exactly as PostgREST would for an API role: inside a transaction,
   * `set local role <role>` and `request.jwt.claims` for authenticated users.
   */
  as(role, sql, { db = "postgres", sub = null, json = false } = {}) {
    const claims = sub ? JSON.stringify({ sub, role }) : JSON.stringify({ role });
    const wrapped = `begin;\nset local role ${role};\nselect set_config('request.jwt.claims', ${lit(claims)}, true) \\g /dev/null\n${sql}\ncommit;`;
    return this.sql(wrapped, { db, json });
  }

  asError(role, sql, opts) {
    try { this.as(role, sql, opts); return null; } catch (e) { return String(e.stderr || e.message); }
  }

  createDb(name) { this.sql(`create database ${name}`, {timeout: 60000}); return name; }

  loadFile(file, db) { return this.sql(readFileSync(path.join(REPO_ROOT, file), "utf8"), { db }); }

  /** Shim + live baseline (+ optionally every migration in order). */
  bootstrap(db, { migrations = true, upTo = null } = {}) {
    this.loadFile("supabase/tests/supabase_shim.sql", db);
    this.loadFile("supabase/baseline/20261206_live_schema_baseline.sql", db);
    if (migrations) for (const m of listMigrations(upTo)) this.loadFile(m, db);
  }

  stop() {
    const pid = path.join(this.data, "postmaster.pid");
    if (existsSync(pid)) {
      try {
        execFileSync(path.join(this.bin, "pg_ctl"),
          ["-D", this.data, "-w", "-t", "20", "-m", "immediate", "stop"],
          { stdio: "ignore", timeout: 25000, killSignal: "SIGKILL" });
      } catch {
        // Never unlink a running server's data directory.
        if (existsSync(pid)) throw new Error("cluster shutdown failed");
      }
    }
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function listMigrations(upTo = null) {
  const dir = path.join(REPO_ROOT, "supabase/migrations");
  return readdirSync(dir).filter((f) => /^\d{14}_.+\.sql$/.test(f)).sort()
    .filter((f) => !upTo || f <= upTo)
    .map((f) => path.join("supabase/migrations", f));
}

export function lit(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Strip volatile fields (timestamps, generated ids) so RPC results compare. */
export function normalize(value) {
  const VOLATILE = new Set(["relay_now", "issued_at", "ack_at", "received_at", "captured_at", "command_id"]);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = VOLATILE.has(k) ? (v === null ? null : "<volatile>") : normalize(v);
    return out;
  }
  return value;
}
