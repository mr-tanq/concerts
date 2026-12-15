// spotify-extended-parser.js — LDE.2a, local-first parser for Spotify
// Extended Streaming History (the GDPR "Extended streaming history" export:
// Streaming_History_Audio_*.json / Streaming_History_Video_*.json, and the
// older endsong_*.json with the same fields).
//
// Pure ES module for the browser (File API) and Node 20+. It needs only
// WebCrypto (globalThis.crypto.subtle) and makes NO network calls. Its output
// is the minimised row format accepted by public.lde_import_put_chunk.
//
// Semantics (docs/lde/SPOTIFY_IMPORT.md):
//   * `ts` is the UTC time the stream ENDED -> ts_basis = "end". The start
//     is NOT computed here; the vault derives start_est = ts - ms_played and
//     marks it as an estimate.
//   * ms_played is kept as given. A missing ms_played stays null.
//   * offline / offline_timestamp are preserved verbatim (meaning unverified).
//   * incognito_mode (private session) records are EXCLUDED by default and
//     included only with { includePrivate: true }.
//   * Minimisation: IP address, user agent, username and the raw platform
//     string are never emitted; country only with { keepCountry: true }.
//   * Unknown fields are reported by NAME only, never by value.
//
// Idempotency: record_key = first 128 bits of SHA-256 over a canonical
// serialisation of the record's semantic fields plus an occurrence ordinal.
// The ordinal counts identical canonical records across the file set, so
// genuinely repeated identical rows stay distinct, while re-parsing the
// same files (in any order) yields the same keys. Keys are computed BEFORE
// the private-session filter, so opting in later does not change any key.

export const PARSER_VERSION = "spotify-ext-2";
export const CHUNK_SIZE = 1000;

// Fields documented for the extended export (old and new names).
const KNOWN_FIELDS = new Set([
  "ts", "username", "platform", "ms_played", "conn_country", "ip_addr", "ip_addr_decrypted",
  "user_agent_decrypted", "master_metadata_track_name", "master_metadata_album_artist_name",
  "master_metadata_album_album_name", "spotify_track_uri", "episode_name", "episode_show_name",
  "spotify_episode_uri", "audiobook_title", "audiobook_uri", "audiobook_chapter_uri", "audiobook_chapter_title",
  "reason_start", "reason_end", "shuffle", "skipped", "offline", "offline_timestamp", "incognito_mode",
]);
// Fields that must never leave the device.
const DROPPED_FIELDS = ["username", "ip_addr", "ip_addr_decrypted", "user_agent_decrypted", "platform", "conn_country"];

export const REASON_CODES = Object.freeze({
  trackdone: 1, fwdbtn: 2, backbtn: 3, endplay: 4, logout: 5, remote: 6, clickrow: 7, playbtn: 8,
  appload: 9, trackerror: 10, "unexpected-exit": 11, "unexpected-exit-while-paused": 12, popup: 13,
  uriopen: 14, persisted: 15, clickside: 16, unknown: 17,
});

export const PLATFORM_CLASSES = Object.freeze({ other: 0, android: 1, ios: 2, desktop: 3, web: 4, device: 5 });

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z$/;
const MIN_TS = Date.parse("2006-01-01T00:00:00Z"); // Spotify did not exist before this
const MAX_STRING = 1000;

export function platformClass(raw) {
  if (raw == null || raw === "") return null;
  const p = String(raw).toLowerCase();
  if (/android/.test(p)) return PLATFORM_CLASSES.android;
  if (/\bios\b|iphone|ipad|ipod/.test(p)) return PLATFORM_CLASSES.ios;
  if (/web[_ ]?player|\bweb\b|chrome|firefox|safari|edge|opera/.test(p)) return PLATFORM_CLASSES.web;
  if (/windows|os ?x|macos|mac\b|linux|desktop/.test(p)) return PLATFORM_CLASSES.desktop;
  if (/cast|sonos|tv|speaker|playstation|xbox|partner|smart|alexa|google[_ ]home|car|tesla|wear|watch|ps4|ps5|roku|bose|denon|yamaha/.test(p)) return PLATFORM_CLASSES.device;
  return PLATFORM_CLASSES.other;
}

/** Normalise an ISO timestamp to millisecond precision ("...sssZ") or null. */
export function normalizeTs(value) {
  if (typeof value !== "string") return null;
  const m = ISO_UTC.exec(value);
  if (!m) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  // Reject calendar rollover (e.g. 2024-02-30 parsing as March 1st).
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3]
      || d.getUTCHours() !== +m[4] || d.getUTCMinutes() !== +m[5] || d.getUTCSeconds() !== +m[6]) return null;
  return d.toISOString();
}

const str = (v) => (typeof v === "string" && v.trim() !== "" ? v.slice(0, MAX_STRING) : null);
const boolOrNull = (v) => (v === true || v === false ? v : null);

function intOrNull(v) {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^\d{1,15}$/.test(v)) return Number(v);
  return null;
}

/**
 * Classify one record. Returns { row, canonical, private, reasons[] } or
 * { invalid: code }. `row` lacks `key` (added once ordinals are known).
 */
export function normalizeRecord(rec, { keepCountry = false } = {}) {
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) return { invalid: "not_an_object" };
  const ts = normalizeTs(rec.ts);
  if (!ts) return { invalid: rec.ts == null ? "missing_ts" : "bad_ts" };
  const tsMs = Date.parse(ts);
  if (tsMs < MIN_TS || tsMs > Date.now() + 86_400_000) return { invalid: "ts_out_of_range" };
  let ms = null;
  if (rec.ms_played != null) {
    ms = intOrNull(rec.ms_played);
    if (ms == null || ms < 0 || ms > 86_400_000) return { invalid: "bad_ms_played" };
  }

  const track = str(rec.master_metadata_track_name), artist = str(rec.master_metadata_album_artist_name);
  const album = str(rec.master_metadata_album_album_name), trackUri = str(rec.spotify_track_uri);
  const episode = str(rec.episode_name), show = str(rec.episode_show_name), episodeUri = str(rec.spotify_episode_uri);
  const book = str(rec.audiobook_title), chapter = str(rec.audiobook_chapter_title);
  const bookUri = str(rec.audiobook_chapter_uri) || str(rec.audiobook_uri);

  let content, a, t, al, uri;
  // Explicit series and chapter metadata wins over generic track fields.
  // Container names are unreliable, especially for mixed Video exports.
  if (book || chapter || bookUri) { content = "audiobook"; a = book; t = chapter; al = null; uri = bookUri; }
  else if (episode || episodeUri || show) { content = "podcast"; a = show; t = episode; al = null; uri = episodeUri; }
  else if (track && artist) { content = "music"; a = artist; t = track; al = album; uri = trackUri; }
  else { content = "unknown"; a = artist; t = track; al = album; uri = trackUri; }

  const reasons = [];
  const reason = (v) => {
    if (v == null || v === "") return null;
    const code = REASON_CODES[String(v)];
    if (code == null) { reasons.push("unmapped_reason"); return 0; }
    return code;
  };
  const offlineTs = rec.offline_timestamp == null ? null : intOrNull(rec.offline_timestamp);
  if (rec.offline_timestamp != null && offlineTs == null) reasons.push("bad_offline_timestamp");
  const country = keepCountry && typeof rec.conn_country === "string" && /^[A-Z]{2}$/.test(rec.conn_country) ? rec.conn_country : null;

  const row = {
    ts, ts_basis: "end", content, ms_played: ms, artist: a, track: t, album: al, uri,
    reason_start: reason(rec.reason_start), reason_end: reason(rec.reason_end),
    skipped: boolOrNull(rec.skipped), shuffle: boolOrNull(rec.shuffle), offline: boolOrNull(rec.offline),
    offline_ts_raw: offlineTs, private_session: rec.incognito_mode === true,
    platform: platformClass(rec.platform), country,
  };
  // Canonical identity of the source record: semantic fields only (no IP,
  // user agent, username, platform or country), with raw reason strings so a
  // later code table does not re-key history.
  const canonical = JSON.stringify([
    ts, ms, trackUri, track, artist, album, episodeUri, episode, show, bookUri, book, chapter,
    rec.reason_start ?? null, rec.reason_end ?? null, boolOrNull(rec.skipped), boolOrNull(rec.shuffle),
    boolOrNull(rec.offline), rec.offline_timestamp ?? null, rec.incognito_mode === true, false, // reserved v1 audio key slot
  ]);
  return { row, canonical, private: rec.incognito_mode === true, reasons };
}

async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Recognise the file kind by name and shape. */
export function classifyFile(name, data) {
  const base = String(name).split(/[\\/]/).pop();
  if (!Array.isArray(data)) return { kind: "unsupported", reason: "not_an_array" };
  const sample = data.find((x) => x && typeof x === "object");
  if (sample && "endTime" in sample && "msPlayed" in sample && !("ts" in sample))
    return { kind: "unsupported", reason: "account_data_streaming_history" }; // non-extended format
  const video = /^Streaming_History_Video_/i.test(base);
  if (!sample) return { kind: "extended", video, empty: true };
  if (video) return { kind: "extended", video: true };
  if (/^(Streaming_History_Audio_|endsong_)/i.test(base)) return { kind: "extended", video: false };
  if ("ts" in sample && "ms_played" in sample) return { kind: "extended", video: false };
  return { kind: "unsupported", reason: "unrecognised_records" };
}

/**
 * Parse a set of files from ONE export.
 * files: [{ name, text }]  (text = file contents) or [{ name, data }] (parsed JSON)
 * Returns { rows, chunks, manifest, manifestHash, report } — rows carry keys.
 */
export async function parseExport(files, { includePrivate = false, keepCountry = false, chunkSize = CHUNK_SIZE, onVideoMusicKey } = {}) {
  if (!(chunkSize >= 1 && chunkSize <= 1000)) throw new Error("chunkSize must be 1..1000");
  const report = {
    parserVersion: PARSER_VERSION, options: { includePrivate, keepCountry },
    files: { accepted: 0, duplicate: 0, unsupported: 0, invalidJson: 0, empty: 0, unsupportedReasons: {} },
    records: { total: 0, valid: 0, invalid: 0, invalidReasons: {}, privateExcluded: 0, privateIncluded: 0, uploaded: 0 },
    content: {}, byYear: {}, offline: 0, offlineTimestampPresent: 0, msPlayedMissing: 0, metadataMissing: 0,
    platformClasses: {}, notes: {}, unknownFields: {}, droppedFieldsPresent: {},
    identicalRecordGroups: 0, crossFileIdenticalRecords: 0, range: { from: null, to: null },
  };
  const seenFiles = new Set();
  const manifestFiles = [];
  const parsed = [];

  const ordered = [...files].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  for (const f of ordered) {
    const text = f.text ?? JSON.stringify(f.data);
    const fileHash = await sha256Hex(text);
    if (seenFiles.has(fileHash)) { report.files.duplicate++; continue; }
    seenFiles.add(fileHash);
    let data;
    try { data = f.data ?? JSON.parse(text); } catch { report.files.invalidJson++; continue; }
    const kind = classifyFile(f.name, data);
    if (kind.kind !== "extended") {
      report.files.unsupported++;
      report.files.unsupportedReasons[kind.reason] = (report.files.unsupportedReasons[kind.reason] || 0) + 1;
      continue;
    }
    if (kind.empty) report.files.empty++;
    report.files.accepted++;
    let fileValid = 0;
    for (const rec of data) {
      report.records.total++;
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        for (const k of Object.keys(rec)) {
          if (!KNOWN_FIELDS.has(k)) report.unknownFields[k.slice(0, 60)] = (report.unknownFields[k.slice(0, 60)] || 0) + 1;
          else if (DROPPED_FIELDS.includes(k) && rec[k] != null) report.droppedFieldsPresent[k] = (report.droppedFieldsPresent[k] || 0) + 1;
        }
      }
      const r = normalizeRecord(rec, { keepCountry });
      if (r.invalid) {
        report.records.invalid++;
        report.records.invalidReasons[r.invalid] = (report.records.invalidReasons[r.invalid] || 0) + 1;
        continue;
      }
      report.records.valid++;
      fileValid++;
      for (const n of r.reasons) report.notes[n] = (report.notes[n] || 0) + 1;
      parsed.push({ ...r, videoContainer: kind.video, file: manifestFiles.length });
    }
    manifestFiles.push({ name: `part-${manifestFiles.length}.json`, sha256: fileHash, records: data.length, valid: fileValid, bytes: text.length });
  }

  // Occurrence ordinals over identical canonical records (stable: keys do
  // not depend on file or record order because identical records are
  // interchangeable).
  const occurrences = new Map();
  for (const p of parsed) {
    const list = occurrences.get(p.canonical);
    if (list) list.push(p); else occurrences.set(p.canonical, [p]);
  }
  for (const list of occurrences.values()) {
    if (list.length > 1) {
      report.identicalRecordGroups++;
      if (new Set(list.map((p) => p.file)).size > 1) report.crossFileIdenticalRecords += list.length;
    }
    for (let i = 0; i < list.length; i++) list[i].row.key = (await sha256Hex(`${list[i].canonical}#${i}`)).slice(0, 32);
  }

  const rows = [];
  for (const p of parsed) {
    if (p.private && !includePrivate) { report.records.privateExcluded++; continue; }
    if (p.private) report.records.privateIncluded++;
    const r = p.row;
    if (p.videoContainer && r.content === "music") onVideoMusicKey?.(r.key);
    rows.push(r);
    report.content[r.content] = (report.content[r.content] || 0) + 1;
    const y = r.ts.slice(0, 4);
    report.byYear[y] = (report.byYear[y] || 0) + 1;
    if (r.offline) report.offline++;
    if (r.offline_ts_raw != null) report.offlineTimestampPresent++;
    if (r.ms_played == null) report.msPlayedMissing++;
    if (r.content === "unknown") report.metadataMissing++;
    const pc = r.platform == null ? "missing" : Object.keys(PLATFORM_CLASSES).find((k) => PLATFORM_CLASSES[k] === r.platform);
    report.platformClasses[pc] = (report.platformClasses[pc] || 0) + 1;
    if (!report.range.from || r.ts < report.range.from) report.range.from = r.ts;
    if (!report.range.to || r.ts > report.range.to) report.range.to = r.ts;
  }
  // Stable upload order: by time, then key.
  rows.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  report.records.uploaded = rows.length;

  const chunks = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    const part = rows.slice(i, i + chunkSize);
    chunks.push({ no: chunks.length, rows: part, hash: await sha256Hex(part.map((r) => r.key).join("")) });
  }
  const manifest = { parser: PARSER_VERSION, options: { includePrivate, keepCountry }, chunkSize,
    files: manifestFiles.map(({ name, sha256, records, bytes }) => ({ name, sha256, records, bytes })) };
  const manifestHash = await sha256Hex(JSON.stringify([PARSER_VERSION, includePrivate, keepCountry, chunkSize,
    manifestFiles.map((f) => f.sha256).sort()]));
  report.chunks = chunks.length;
  return { rows, chunks, manifest, manifestHash, report };
}
