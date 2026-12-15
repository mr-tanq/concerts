// Private operator workflow. Never prints paths, manifests, rows or tokens.
import { readFileSync, statSync } from "node:fs";
import { verify } from "../backup/lde-backup.mjs";
import { importParsed, ImportStopped } from "../../../js/lde/import-client.js";
import { THRESHOLDS } from "../../../js/lde/capacity-estimate.js";
import { spotifyPreflight } from "./spotify-preflight.mjs";

const MiB = 1048576;
const stop = (code,detail) => { throw new ImportStopped(code,detail); };
const count = n => Number.isSafeInteger(n) && n >= 0;

export function attestBackup(input) {
  const manifest = JSON.parse(readFileSync(input + ".manifest.json", "utf8"));
  const age = Date.now() - Date.parse(manifest.createdAt);
  if (!Number.isFinite(age) || age < 0 || age > 86400000 ||
      !["private","public","lde"].every(s => manifest.schemas?.includes(s)) ||
      !Object.hasOwn(manifest.tableRowCounts ?? {}, "lde.observations") ||
      statSync(input).mode & 0o077) stop("lde_backup_required");
  const check = verify({input});
  if (!check.ok || !check.manifest || !check.tableDataEntries) stop("lde_backup_required");
  return Date.parse(manifest.createdAt);
}

// Current DB bytes include every received chunk. Reserve remaining raw
// rows once, but budget ALL staged rows for derived data. No discount for
// predicted matches, GC, duplicates or unverified frees.
export function livePlan(parsed, cap, evidence) {
  const d = cap?.deep;
  if (!d || d.ready !== true || d.legacySpotify !== false || !count(d.music) || !count(d.listens) ||
      !count(cap.database_bytes) || !cap.database_bytes ||
      !Number.isFinite(cap.active_build_mb) || cap.active_build_mb <= 0 ||
      !Number.isFinite(cap.stop_mb) || cap.stop_mb <= 0 || !Number.isFinite(cap.warn_mb) ||
      !["ok","warn"].includes(cap.status)) stop("lde_deep_not_ready");
  const received = new Set();
  if (d.status === "staging") {
    if (d.manifest !== parsed.manifestHash || !d.chunks || !count(d.inserted) ||
        !count(d.received) || d.inserted > d.received) stop("lde_manifest_conflict");
    let rows = 0;
    for (const [no, hash] of Object.entries(d.chunks)) {
      const chunk = parsed.chunks[no];
      if (!chunk || chunk.hash !== hash) stop("lde_chunk_conflict");
      received.add(chunk.no);
      rows += chunk.rows.length;
    }
    if (evidence && Array.from(received).some(no=>!Number.isSafeInteger(no)||no<0||no>=received.size))
      stop("lde_chunk_conflict");
    if (rows !== d.received) stop("lde_manifest_conflict");
  } else if (d.status !== null && d.status !== "committed") stop("lde_batch_in_progress");
  const packed = d.packed === true && d.serverMajor === 17;
  if(packed && (!count(d.buildBpl)||!d.buildBpl||!count(d.projectionBpl)||!d.projectionBpl))
    stop("lde_deep_not_ready");
  const remaining = parsed.chunks.filter(c => !received.has(c.no)).flatMap(c => c.rows);
  const bytes = rows => {
    const { counts } = spotifyPreflight({ ...parsed, rows });
    return counts.observations * 300 + counts.sourceTracks * 270 + counts.recordings * 260 +
      counts.artists * 180 + counts.uriBytes;
  };
  // put_chunk interns identities before inserting observations. Only a
  // verified, fully inserted prefix can already own an exact metadata tuple.
  const raw = evidence && received.size && d.received===d.inserted
    ? bytes(parsed.chunks.flatMap(c=>c.rows))-bytes(parsed.chunks.slice(0,received.size).flatMap(c=>c.rows))
    : bytes(remaining);
  const incoming = remaining.length + (d.status === "staging" ? d.inserted : 0);
  const total = d.music + incoming;
  const bpl = d.listens >= 1000 ? Math.ceil((cap.active_build_mb + 0.001) * MiB / d.listens) : 200;
  const buildFloor = packed ? Math.max(200,d.buildBpl) : 170;
  const build = Math.ceil(total * Math.max(buildFloor,bpl,evidence?.nextBpl ?? 0) * 11 / 10);
  const projection = Math.ceil(total * (packed ? Math.max(100,d.projectionBpl) : 100) * 11 / 10) + MiB;
  const first = cap.database_bytes + Math.ceil(raw * 1.15) + build + projection;
  // Server gates run in sequence. The build-start allowance is virtual.
  // Projection starts with the physical packed build already on disk.
  // Keep the larger guard and bound both by observed generation costs.
  if (evidence && (evidence.major!==17 || !packed || !d.snapshot || d.snapshot !== evidence.snapshot || d.music !== evidence.music ||
      d.listens !== evidence.listens || !["nextBpl","buildBytes","stageBytes","servedBytes","measured","baseline","importBytes"]
        .every(k=>count(evidence[k])))) stop("lde_rehearsal_mismatch");
  const served = Math.max(incoming * 220, evidence?.servedBytes ?? 0);
  const staging = packed ? Math.max(build, Math.max(total * 64, evidence?.buildBytes ?? 0) + projection,
    evidence?.stageBytes ?? 0) : total * 300;
  const next = cap.database_bytes + Math.ceil((raw + served + staging) * 1.15);
  // Aggregate byte counts only. Keep the two independent estimates auditable.
  const components = { database:cap.database_bytes, raw, served, staging,
    reserve:next-cap.database_bytes-raw-served-staging };
  // Recheck the independent reserved peak against live growth. During
  // staging only the bytes observed at the same prefix can offset growth.
  const prefix = d.status === "staging" ? d.received : 0;
  const offset = evidence?.prefixes?.[prefix];
  if(evidence && (!count(offset) || offset>evidence.importBytes)) stop("lde_rehearsal_mismatch");
  const measured = evidence ? evidence.measured + Math.max(0,cap.database_bytes-evidence.baseline-offset) : 0;
  const peak = Math.max(first, next, measured);
  if (!count(peak) || peak >= Math.min(THRESHOLDS.stopMb, cap.stop_mb) * MiB) stop("lde_capacity_projected_stop",{first,next,peak,components,measured,packed});
  return { first, next, peak, components, measured, packed, warn: peak >= Math.min(THRESHOLDS.warnMb, cap.warn_mb) * MiB, remaining: remaining.length };
}

export async function guardedSpotify(parsed, transport, { backupAt, reviewed, warnings, evidence, maxChunks = 25, rollback } = {}) {
  const report = spotifyPreflight(parsed);
  if (!reviewed || !count(maxChunks) || !maxChunks || maxChunks > 25) stop("lde_review_required");
  if (!rollback && (!parsed.rows.length || parsed.manifest.options.includePrivate ||
      parsed.manifest.options.keepCountry || report.warnings.some(w =>
        ["invalid_records","invalid_json","unsupported_files","cross_file_identical_records"].includes(w))))
    stop("lde_input_review_required");
  const checked = {
    async call(fn,args) {
      if (fn === "lde_capacity_status" || fn === "lde_import_commit" || fn === "lde_import_rollback") {
        const age = Date.now() - backupAt;
        if (!Number.isFinite(age) || age < 0 || age > 86400000) stop("lde_backup_required");
        const cap = await transport.call("lde_capacity_status",{});
        const d = cap?.deep;
        if (rollback) {
          if (!count(rollback) || d?.batch !== rollback || d.manifest !== parsed.manifestHash ||
              !["committed","staging","rolling_back"].includes(d.status)) stop("lde_rollback_mismatch");
        } else if (!(d?.status === "committed" && d.manifest === parsed.manifestHash)) {
          // The packed reduction is only available to verified CLI callers.
          const plan = livePlan(parsed,evidence ? cap : {...cap,deep:{...d,packed:false}},evidence);
          if ((plan.warn || report.warnings.length) && !warnings) stop("lde_warning_review_required");
          if (fn === "lde_import_commit" && (plan.remaining || d.batch !== args.p_batch))
            stop("lde_manifest_conflict");
        }
        if (fn === "lde_capacity_status") return cap;
      }
      return transport.call(fn,args);
    }
  };
  if (rollback) {
    // LIFO and owner checks also enforced inside the existing RPC.
    return checked.call("lde_import_rollback",{p_batch:rollback,p_max_rows:20000});
  }
  return importParsed(parsed,checked,{maxChunks,capacityEvery:5,retries:3});
}
