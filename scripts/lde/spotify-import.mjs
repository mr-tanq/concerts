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
//   --rebuild           after --upload, rebuild and activate the listens
//
// Refuses: export files or reports inside a git working tree, and any
// upload when CI=true. Extract the Spotify zip yourself first; the files
// stay on this machine.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parseExport } from "../../js/lde/spotify-extended-parser.js";
import { importParsed, rebuild, postgrestTransport } from "../../js/lde/import-client.js";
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

function collect(inputs) {
  const out = [];
  for (const p of inputs) {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const n of readdirSync(p).sort()) if (/\.json$/i.test(n)) out.push(path.join(p, n));
    } else out.push(p);
  }
  return out.filter((f) => /^(Streaming_History_(Audio|Video)_.*|endsong_?\d*)\.json$/i.test(path.basename(f)) || /\.json$/i.test(f));
}

export async function main(argv, env = process.env) {
  const opts = { inputs: [], includePrivate: false, keepCountry: false, report: null, upload: false, rebuild: false, currentMb: null, existingListens: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v == null || v.startsWith("--")) fail(a + " needs a value"); return v; };
    if (a === "--current-mb") { opts.currentMb = Number(val()); if (!Number.isFinite(opts.currentMb) || opts.currentMb < 0) fail("invalid --current-mb"); }
    else if (a === "--existing-listens") { opts.existingListens = Number(val()); if (!Number.isSafeInteger(opts.existingListens) || opts.existingListens < 0) fail("invalid --existing-listens"); }
    else if (a === "--include-private") opts.includePrivate = true;
    else if (a === "--keep-country") opts.keepCountry = true;
    else if (a === "--report") opts.report = val();
    else if (a === "--upload") opts.upload = true;
    else if (a === "--rebuild") opts.rebuild = true;
    else if (a.startsWith("--")) fail(`unknown option ${a}`);
    else opts.inputs.push(a);
  }
  if (!opts.inputs.length) fail("give the extracted export files or their directory");
  if (opts.upload && env.CI === "true") fail("refusing: uploads never run in CI");
  const files = collect(opts.inputs);
  if (!files.length) fail("no .json files found");
  for (const f of files) if (insideGitWorktree(f)) fail("refusing: export files must not be inside a git working tree");
  if (opts.report && insideGitWorktree(opts.report)) fail("refusing: --report path is inside a git working tree");

  const parsed = await parseExport(files.map((f) => ({ name: path.basename(f), text: readFileSync(f, "utf8") })),
    { includePrivate: opts.includePrivate, keepCountry: opts.keepCountry });
  const out = { mode: opts.upload ? "upload" : "dry-run", report: parsed.report, preflight: spotifyPreflight(parsed, opts) };

  if (opts.upload) {
    if (!env.LDE_SUPABASE_URL || !env.LDE_SUPABASE_API_KEY || !env.LDE_ACCESS_TOKEN)
      fail("--upload needs LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY and LDE_ACCESS_TOKEN (owner session)");
    // Fail closed until Spotify cross-source reconciliation and the full
    // capacity rehearsal are implemented and independently reviewed.
    fail("Spotify production upload is not yet validated; use dry run only");
    const t = postgrestTransport({ url: env.LDE_SUPABASE_URL, apiKey: env.LDE_SUPABASE_API_KEY, accessToken: env.LDE_ACCESS_TOKEN });
    out.upload = await importParsed(parsed, t, { onProgress: (p) => p.phase === "upload" && process.stderr.write(`\rchunks ${p.done}/${p.total}`) });
    process.stderr.write("\n");
    if (opts.rebuild) out.build = await rebuild(t);
  }
  const text = JSON.stringify(out, null, 2) + "\n";
  if (opts.report) writeFileSync(opts.report, text, { mode: 0o600 });
  process.stdout.write(text);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e) => fail(e.code || e.message));
}
