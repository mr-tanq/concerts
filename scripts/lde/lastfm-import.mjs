#!/usr/bin/env node
// lastfm-import.mjs — private local interface for LDE.3b (Last.fm history).
// Runs on any Node 18+ (Termux on Android included); no dependencies.
//
//   node scripts/lde/lastfm-import.mjs <export.json> [options]
//
// DRY RUN by default: streams the Last.fm JSON export (ghan.nl format, a root
// array of user.getRecentTracks pages) on this device and prints COUNTS ONLY:
// no artist, track or album names, no user name, no individual play times.
// Nothing is sent anywhere during a dry run (no network call is made).
//
// Options:
//   --report <file>          also write the report JSON (mode 600; refused inside a git working tree)
//   --current-mb <n>         current database size (lde_capacity_status / capacity-check.sql)
//                            so the dry run can project the size after the import
//   --existing-listens <n>   listens already in the vault (for the rebuild peak; default 0)
//   --declare-complete       declare that the export holds EVERY scrobble of its date range
//                            (coverage "complete, declared by owner"); without it: "unknown"
//
// Upload (only with the owner's approval, after a fresh VERIFIED backup):
//   --upload                 needs LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY (publishable key)
//                            and LDE_ACCESS_TOKEN (the OWNER's session token; never the
//                            service-role key, never a relay secret)
//   --backup-verified <date> YYYY-MM-DD of the verified backup taken for this import
//                            (today or yesterday, UTC); refused otherwise
//   --accept-warnings        upload even though the report lists warnings (missing pages, ...)
//   --max-chunks <n>         send at most n chunks of 1,000 now; run again to continue
//   --rebuild --timezone <tz> after the commit, build and project by hand; skipped when
//                            automatic processing (LDE.6d) is on, which does it by itself
//
// Refuses: an export or report inside a git working tree, more than one
// export at a time, uploads when CI=true, and uploads without an owner
// session, a backup date or the capacity to take them.

import { createReadStream, statSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLastfmParser, createJsonArraySplitter, manifestHashOf, SOURCE } from "../../js/lde/lastfm-export-parser.js";
import { estimateImportCapacity, BYTES, THRESHOLDS } from "../../js/lde/capacity-estimate.js";
import { importParsed, rebuild, postgrestTransport, ImportStopped } from "../../js/lde/import-client.js";

// Local, owner-run only: the projection RPCs stay out of public site code
// (scripts/lde-privacy-guard.test.mjs), so this lives with the CLI.
/** Run a projection of the active build to completion (resumable: start resumes an unfinished run). */
export async function project(transport, timezone, { onProgress = () => {} } = {}) {
  const s = await transport.call("lde_projection_start", { p_timezone: timezone });
  if (s.noop) return { run: s.run_id, noop: true };
  for (;;) {
    const r = await transport.call("lde_projection_step", { p_run: s.run_id });
    onProgress({ phase: "project", step: r.step ?? null });
    if (r.failed) throw new ImportStopped("lde_projection_failed", { failure: r.failure ?? null });
    if (r.done) return { run: s.run_id, done: true };
  }
}

class CliError extends Error {}
const fail = (msg) => { throw new CliError(msg); };
const say = (stderr, line) => stderr.write(`${line}\n`);

export function insideGitWorktree(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

/** Stream one export file through the splitter and the parser (memory: one page at a time, plus the rows). */
export async function parseFile(file, { declaredComplete = false, now = Date.now(), onPage = () => {} } = {}) {
  const bytes = statSync(file).size;
  const fileHash = createHash("sha256");
  const parser = createLastfmParser({ declaredComplete, now, sha256Hex });
  // The file's hash is known only at the end of the single pass; it is set then.
  parser.beginFile({ sha256: "0".repeat(64), bytes });
  let n = 0;
  const splitter = createJsonArraySplitter((text) => {
    let obj;
    try { obj = JSON.parse(text); } catch { parser.invalidPage(); onPage(++n); return; }
    parser.addPage(obj);
    onPage(++n);
  });
  await new Promise((resolve, reject) => {
    const s = createReadStream(file, { highWaterMark: 1 << 20 });
    s.on("data", (chunk) => { try { fileHash.update(chunk); splitter.push(chunk); } catch (e) { s.destroy(); reject(e); } });
    s.on("error", reject);
    s.on("end", () => { try { splitter.end(); resolve(); } catch (e) { reject(e); } });
  });
  const digest = fileHash.digest("hex");
  const parsed = await parser.finish();
  parsed.manifest.files[0].sha256 = digest;
  parsed.manifestHash = manifestHashOf(parsed.manifest.chunkSize, [digest], sha256Hex);
  return parsed;
}

function utcDay(ms) { return new Date(ms).toISOString().slice(0, 10); }

function summary(r, cap) {
  const lines = [
    `Last.fm export: ${r.pages.total} pages (declared ${r.pages.declaredTotalPages ?? "?"}), ${r.entries.total} entries`,
    `  dated scrobbles: ${r.entries.dated}   now playing (excluded): ${r.entries.nowPlaying}   invalid: ${r.entries.invalid}`,
    `  to import: ${r.records.uploaded} in ${r.chunks} chunks   range: ${r.range.from?.slice(0, 10) ?? "-"} .. ${r.range.to?.slice(0, 10) ?? "-"}`,
    `  declared total in the export: ${r.declaredScrobbles.min ?? "?"}..${r.declaredScrobbles.max ?? "?"}`,
    `  duplicates (all kept): identical extra ${r.duplicates.identicalExtraRecords}, at page boundaries ${r.duplicates.pageBoundaryIdentical}, ` +
      `same second other track ${r.duplicates.sameSecondOtherTrack}, expected vault suspects ${r.duplicates.expectedDuplicateSuspects}`,
    `  MusicBrainz ids: track ${r.metadata.trackMbid}, artist ${r.metadata.artistMbid}, album ${r.metadata.albumMbid}; album missing ${r.metadata.albumMissing}`,
    `  durations stated: ${r.durations.stated} (none estimated)   text repairs: ${JSON.stringify(r.notes)}`,
    `  capacity: +${cap.addedMb.served} MB served, +${cap.peakExtraMb} MB more at the rebuild peak` +
      (cap.servedMb != null ? `; projected ${cap.servedMb} MB, peak ${cap.peakMb} MB (${cap.verdict})` : " (pass --current-mb for a verdict)"),
    `  warnings: ${r.warnings.length ? r.warnings.join(", ") : "none"}`,
  ];
  return lines.join("\n");
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const o = { inputs: [], report: null, currentMb: null, existingListens: 0, declareComplete: false, upload: false,
    backupVerified: null, acceptWarnings: false, maxChunks: Infinity, rebuild: false, timezone: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v == null || v.startsWith("--")) fail(`${a} needs a value`); return v; };
    if (a === "--report") o.report = val();
    else if (a === "--current-mb") { o.currentMb = Number(val()); if (!(o.currentMb >= 0)) fail("--current-mb must be a number"); }
    else if (a === "--existing-listens") { o.existingListens = Number(val()); if (!Number.isSafeInteger(o.existingListens) || o.existingListens < 0) fail("--existing-listens must be a whole number"); }
    else if (a === "--declare-complete") o.declareComplete = true;
    else if (a === "--upload") o.upload = true;
    else if (a === "--backup-verified") o.backupVerified = val();
    else if (a === "--accept-warnings") o.acceptWarnings = true;
    else if (a === "--max-chunks") { o.maxChunks = Number(val()); if (!Number.isSafeInteger(o.maxChunks) || o.maxChunks < 1) fail("--max-chunks must be a positive whole number"); }
    else if (a === "--rebuild") o.rebuild = true;
    else if (a === "--timezone") o.timezone = val();
    else if (a.startsWith("--")) fail(`unknown option ${a}`);
    else o.inputs.push(a);
  }
  if (o.inputs.length !== 1) fail("give exactly one Last.fm JSON export (import each export as its own batch)");
  const file = o.inputs[0];
  if (!existsSync(file) || !statSync(file).isFile()) fail("the export file does not exist");
  if (insideGitWorktree(file)) fail("refusing: the export must not be inside a git working tree");
  if (o.report && insideGitWorktree(o.report)) fail("refusing: --report path is inside a git working tree");
  if (o.rebuild && !o.upload) fail("--rebuild needs --upload");
  if (o.rebuild && !o.timezone) fail("--rebuild needs --timezone (the IANA time zone for the statistics, e.g. Europe/Amsterdam)");
  if (o.timezone && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$|^UTC$/.test(o.timezone)) fail("--timezone must be an IANA name such as Europe/Amsterdam");
  if (o.upload) {
    if (env.CI === "true") fail("refusing: uploads never run in CI");
    if (!env.LDE_SUPABASE_URL || !env.LDE_SUPABASE_API_KEY || !env.LDE_ACCESS_TOKEN)
      fail("--upload needs LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY and LDE_ACCESS_TOKEN (owner session)");
    if (!o.backupVerified || !/^\d{4}-\d{2}-\d{2}$/.test(o.backupVerified)
        || ![utcDay(now), utcDay(now - 86_400_000)].includes(o.backupVerified))
      fail("--upload needs --backup-verified YYYY-MM-DD: a backup taken AND verified today or yesterday (UTC) for this import");
  }

  let lastShown = 0;
  const parsed = await parseFile(file, { declaredComplete: o.declareComplete, now,
    onPage: (n) => { if (n - lastShown >= 100) { lastShown = n; stderr.write(`\rpages ${n}`); } } });
  if (lastShown) stderr.write("\n");
  const r = parsed.report;
  const id = r.identity;
  const capacity = estimateImportCapacity({ observations: r.records.uploaded, ...id, currentMb: o.currentMb, existingListens: o.existingListens });
  const out = { mode: o.upload ? "upload" : "dry-run", network: o.upload ? "owner session" : "none", report: r, capacity };

  if (o.upload) {
    if (r.warnings.length && !o.acceptWarnings) fail(`refusing: the report lists warnings (${r.warnings.join(", ")}); review them, then pass --accept-warnings`);
    if (!r.records.uploaded) fail("nothing to import");
    const t = postgrestTransport({ url: env.LDE_SUPABASE_URL, apiKey: env.LDE_SUPABASE_API_KEY, accessToken: env.LDE_ACCESS_TOKEN, fetchImpl });
    const cap = await t.call("lde_capacity_status", {});
    const existing = cap.active_build_mb != null ? Math.round((cap.active_build_mb * 1048576) / BYTES.buildListen) : 0;
    const stopMb = Math.min(THRESHOLDS.stopMb, cap.stop_mb ?? THRESHOLDS.stopMb);
    if (!Number.isFinite(stopMb) || stopMb <= 0) fail("refusing: invalid capacity threshold");
    out.capacity = estimateImportCapacity({ thresholds: {...THRESHOLDS,stopMb}, observations: r.records.uploaded, ...id, currentMb: Number(cap.database_mb), existingListens: existing });
    if (cap.status === "stop" || cap.status === "critical" || out.capacity.verdict === "stop")
      fail(`refusing: capacity (now ${cap.database_mb} MB, projected peak ${out.capacity.peakMb} MB, stop at ${stopMb} MB)`);
    out.upload = await importParsed(parsed, t, { source: SOURCE, declaredComplete: o.declareComplete, maxChunks: o.maxChunks, retries: 4,
      onProgress: (p) => p.phase === "upload" && stderr.write(`\rchunks ${p.done}/${p.total}`) });
    stderr.write("\n");
    if (out.upload.status !== "committed") {
      out.next = `staging: ${out.upload.remaining} chunks left; run the same command again to continue`;
    } else if (o.rebuild) {
      let auto = null;
      try { auto = await t.call("lde_auto_status", {}); } catch { auto = null; }   // LDE.6d absent: build by hand
      if (auto?.enabled) out.next = "automatic processing is on: it rebuilds and projects by itself after the quiet period";
      else {
        out.build = await rebuild(t, { onProgress: (p) => stderr.write(`\rbuild ${p.done ?? ""}/${p.total ?? ""}`) });
        stderr.write("\n");
        out.projection = await project(t, o.timezone);
      }
    } else {
      out.next = "committed; the vault needs a rebuild (automatic processing does it if on; otherwise run again with --rebuild --timezone <tz>)";
    }
  }
  const text = JSON.stringify(out, null, 2) + "\n";
  if (o.report) writeFileSync(o.report, text, { mode: 0o600 });
  stdout.write(text);
  say(stderr, summary(r, out.capacity));
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`lastfm-import: ${e instanceof CliError ? e.message : (e.code || e.message)}\n`);
    process.exit(2);
  });
}
