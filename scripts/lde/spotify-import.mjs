#!/usr/bin/env node
// spotify-import.mjs — private local interface for LDE.2a.
//
//   node scripts/lde/spotify-import.mjs <files-or-directories...> [options]
//
// DRY RUN by default: parses Spotify Extended Streaming History files on this
// machine and prints a report of COUNTS ONLY (no titles, artists, timestamps
// of individual plays). Nothing is sent anywhere.
//
// Options:
//   --include-private   include private-session (incognito) plays (default: excluded)
//   --keep-country      keep conn_country (default: dropped)
//   --report <file>     also write the report JSON (outside any git repository)
//   --current-mb <n>    database size in MiB for offline capacity estimate
//   --existing-listens <n> active canonical listen count for that estimate
//   --upload            upload to the Listening Vault with an OWNER SESSION:
//                       LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY, LDE_ACCESS_TOKEN
//                       (never the service-role key, never a relay secret)
//   --rollback <batch> one bounded rollback step (same inputs as upload)
//   --backup <file> --reviewed --accept-warnings   see DEEP_LISTENING.md
//
// Refuses: export files or reports inside a git working tree, and any
// upload when CI=true. Extract the Spotify zip yourself first; the files
// stay on this machine.

import { realpathSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parseExport } from "../../js/lde/spotify-extended-parser.js";
import { readEvidence } from "./import/spotify-evidence.mjs";
import { attestBackup, guardedSpotify } from "./import/spotify-gate.mjs";
import { postgrestTransport } from "../../js/lde/import-client.js";
import { spotifyPreflight } from "./import/spotify-preflight.mjs";

function fail(msg) { process.stderr.write(`spotify-import: ${msg}\n`); process.exit(2); }

export function insideGitWorktree(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function collect(inputs) {
  const out = [];
  for (const p of inputs) {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const n of readdirSync(p).sort()) if (/\.json$/i.test(n)) out.push(path.join(p, n));
    } else out.push(p);
  }
  return out.filter((f) => /^(Streaming_History_(Audio|Video)_.*|endsong_?\d*)\.json$/i.test(path.basename(f)));
}

export async function main(argv, env = process.env) {
  const opts = { inputs: [], includePrivate: false, keepCountry: false, report: null, upload: false,  currentMb: null, existingListens: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v == null || v.startsWith("--")) fail(a + " needs a value"); return v; };
    if (a === "--current-mb") { opts.currentMb = Number(val()); if (!Number.isFinite(opts.currentMb) || opts.currentMb < 0) fail("invalid --current-mb"); }
    else if (a === "--existing-listens") { opts.existingListens = Number(val()); if (!Number.isSafeInteger(opts.existingListens) || opts.existingListens < 0) fail("invalid --existing-listens"); }
    else if (a === "--include-private") opts.includePrivate = true;
    else if (a === "--keep-country") opts.keepCountry = true;
    else if (a === "--report") opts.report = val();
    else if (a === "--upload") opts.upload = true;
    else if (a === "--rollback") {
      opts.rollback = Number(val());
      if (!Number.isSafeInteger(opts.rollback) || opts.rollback < 1) fail("invalid batch");
    } else if (a === "--backup") opts.backup = val();
    else if (a === "--reviewed") opts.reviewed = true;
    else if (a === "--accept-warnings") opts.warnings = true;
    else if (a.startsWith("--")) fail("unknown option");
    else opts.inputs.push(a);
  }
  if (!opts.inputs.length) fail("give the extracted export files or their directory");
  if (opts.upload && opts.rollback) fail("choose only one operation");
  const write = opts.upload || opts.rollback;
  if (write && env.CI) fail("refusing: uploads never run in CI");
  const files = collect(opts.inputs);
  if (!files.length) fail("no .json files found");
  for (const f of files) if (insideGitWorktree(f) || insideGitWorktree(realpathSync(f))) fail("refusing: export files must not be inside a git working tree");
  if (opts.report && (insideGitWorktree(opts.report) || insideGitWorktree(path.join(realpathSync(path.dirname(opts.report)), "report")))) fail("refusing: --report path is inside a git working tree");

  if (opts.report && existsSync(opts.report)) fail("report already exists");
  const parsed = await parseExport(files.map(f => ({ name: path.basename(f), text: readFileSync(f, "utf8") })),
    { includePrivate: opts.includePrivate, keepCountry: opts.keepCountry });
  const { range, unknownFields, ...report } = parsed.report;
  report.unknownFieldCount = Object.keys(unknownFields).length;
  const out = { mode: opts.rollback ? "rollback" : opts.upload ? "upload" : "dry-run", report, preflight: spotifyPreflight(parsed, opts) };

  if (write) {
    if (!env.LDE_SUPABASE_URL || !env.LDE_SUPABASE_API_KEY || !env.LDE_ACCESS_TOKEN)
      fail("--upload needs LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY and LDE_ACCESS_TOKEN (owner session)");
    if (!opts.backup || !opts.reviewed) fail("operation not yet validated: --backup and --reviewed required");
    for (const f of [opts.backup, opts.backup + ".manifest.json"])
      if (insideGitWorktree(f) || insideGitWorktree(realpathSync(f))) fail("backup inside a git working tree");
    const backupAt = attestBackup(opts.backup);
    const url = new URL(env.LDE_SUPABASE_URL);
    const claims = token => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    const apiKey = env.LDE_SUPABASE_API_KEY, accessToken = env.LDE_ACCESS_TOKEN;
    if (url.protocol !== "https:" || url.username || url.password || url.origin !== env.LDE_SUPABASE_URL.replace(/\/$/, "") ||
        (!apiKey.startsWith("sb_publishable_") && claims(apiKey).role !== "anon") ||
        claims(accessToken).role !== "authenticated" || !claims(accessToken).sub ||
        claims(accessToken).iss !== url.origin + "/auth/v1") fail("owner session required");
    const t = postgrestTransport({ url: url.origin, apiKey, accessToken,
      fetchImpl: (target, init) => fetch(target,{ ...init, redirect:"error" }) });
    const evidence = opts.rollback ? undefined : readEvidence(opts.backup,claims(accessToken).sub,parsed.manifestHash);
    out.result = await guardedSpotify(parsed, t, { ...opts, backupAt, evidence });
  }
  const text = JSON.stringify(out, null, 2) + "\n";
  if (opts.report) writeFileSync(opts.report, text, { mode: 0o600, flag: "wx" });
  process.stdout.write(text);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e) => fail(/^lde_[a-z0-9_]+$/.test(e.code) ? e.code : "operation failed"));
}
