// Local-only diagnostic for Spotify imports. No network, no individual rows in output.
import { estimateImportCapacity } from "../../../js/lde/capacity-estimate.js";

export function spotifyPreflight(parsed, { currentMb = null, existingListens = null } = {}) {
  if (currentMb !== null && (!Number.isFinite(currentMb) || currentMb < 0))
    throw new Error("invalid current database size");
  if (existingListens !== null && (!Number.isSafeInteger(existingListens) || existingListens < 0))
    throw new Error("invalid existing listen count");
  const sourceKeys = new Set(), artists = new Set();
  let uriBytes = 0, music = 0, measuredMusicMs = 0, measuredMusicRows = 0;
  for (const r of parsed.rows) {
    // Count distinct full metadata tuples, without assuming that any
    // identity is already present in the database. Recording count uses
    // the same conservative bound; this is a model, not a measured peak.
    const key = JSON.stringify([r.content, r.artist, r.track, r.album, r.uri]);
    if (!sourceKeys.has(key)) {
      sourceKeys.add(key);
      if (r.uri) uriBytes += Buffer.byteLength(r.uri, "utf8");
    }
    artists.add(r.artist ?? null);
    if (r.content === "music") {
      music++;
      if (r.ms_played != null) {
        measuredMusicRows++;
        measuredMusicMs += r.ms_played;
      }
    }
  }
  const counts = { observations: parsed.rows.length, sourceTracks: sourceKeys.size,
    recordings: sourceKeys.size, artists: artists.size, uriBytes };
  const capacity = estimateImportCapacity({ ...counts,
    currentMb: existingListens === null ? null : currentMb,
    existingListens: existingListens ?? 0 });
  const warnings = [];
  if (parsed.report.records.invalid) warnings.push("invalid_records");
  if (parsed.report.files.invalidJson) warnings.push("invalid_json");
  if (parsed.report.files.unsupported) warnings.push("unsupported_files");
  if (parsed.report.files.duplicate) warnings.push("duplicate_files");
  if (parsed.report.crossFileIdenticalRecords) warnings.push("cross_file_identical_records");
  if (!parsed.rows.length) warnings.push("empty_import");
  return { counts, music, measuredMusicRows, measuredMusicMs, warnings, capacity,
    suppliedCurrentMb: currentMb, suppliedExistingListens: existingListens,
    readiness: "not_validated", model: "conservative_generic_not_measured",
    note: "Raw source duration is not canonical listening time. Capacity requires a full synthetic rehearsal and a verified live preflight." };
}
