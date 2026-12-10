// lastfm-export-parser.js — LDE.3b, local-first parser for a Last.fm
// scrobble history exported as JSON pages of user.getRecentTracks (the
// ghan.nl exporter's format: a root ARRAY of page objects, each
// { track: [...], "@attr": { page, perPage, totalPages, total, user } }).
// The same shapes from the API itself are accepted: a page wrapped in
// { recenttracks: {...} }, a page whose `track` is a single object, and the
// `extended=1` artist form ({ name, mbid, url, image }).
//
// Pure ES module for Node 18+ and the browser. NO network calls. Hashing
// uses WebCrypto unless a `sha256Hex` function is injected (the CLI passes
// node:crypto, which is faster). The output rows are the minimised format
// accepted by public.lde_import_put_chunk (LDE.1b), so the existing vault
// takes them with no schema change.
//
// Semantics (docs/lde/LASTFM_IMPORT.md):
//   * `date.uts` is the scrobble time, when the track STARTED: ts_basis =
//     "start", second precision, preserved exactly.
//   * Now-playing entries ("@attr": { nowplaying: "true" }) are not
//     scrobbles: never imported, counted in the report.
//   * Last.fm states no play duration: ms_played and duration_ms stay null.
//     Nothing is estimated (the vault counts a Last.fm play as
//     `source_asserted`).
//   * Artist, track and album are kept exactly as exported (Unicode intact,
//     no trimming, no case or normalisation change). Only what PostgreSQL
//     cannot store is repaired, and counted: NUL characters are removed and
//     lone UTF-16 surrogates become U+FFFD; a name over 1,000 characters is
//     cut at a character boundary.
//   * MusicBrainz identifiers (track, artist, album), when present and well
//     formed, are preserved in the row's `uri` as
//     "mbid:track=<uuid>;artist=<uuid>;album=<uuid>" (only those present).
//   * Images, URLs, `streamable`, `loved` and the date's display text are
//     not kept. The exporting account's user name (in "@attr") never leaves
//     the parser: not in rows, the manifest or the report.
//   * Repeated identical scrobbles are KEPT, each with its own key (an
//     occurrence ordinal), and reported. The vault flags plays of the same
//     recording within 30 s as duplicate suspects, still counted, for the
//     owner to confirm or dismiss. Nothing is discarded automatically.
//
// Idempotency: record_key = first 128 bits of SHA-256 over a canonical
// serialisation (uts, artist, artist mbid, track, track mbid, album, album
// mbid) plus "#" and the occurrence ordinal. Keys do not depend on page
// order, page size, the exporter's artist form, images, URLs or loved
// state, so a later export of the same account re-uses every earlier key and
// adds only new scrobbles.

export const PARSER_VERSION = "lastfm-json-1";
export const SOURCE = "lastfm_export";
export const CHUNK_SIZE = 1000;
export const MAX_TEXT = 1000;                         // characters, as the server checks
const MIN_TS = Date.parse("2002-01-01T00:00:00Z");    // Audioscrobbler began in 2002
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN_ITEM_FIELDS = new Set(["artist", "streamable", "image", "mbid", "album", "name", "url", "date", "@attr", "loved"]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// ---------------------------------------------------------------------------
// Streaming splitter: yields the elements of a root JSON array one at a time,
// so a 115 MB export never has to be parsed (or even held) as one value.
// ---------------------------------------------------------------------------
export class SplitError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * createJsonArraySplitter(onElement) -> { push(bytes), end() }
 * onElement(text, index) receives the UTF-8 text of each top-level element.
 * A root OBJECT is accepted too: it is collected whole and delivered once at
 * end() (for an API response saved as one object).
 */
export function createJsonArraySplitter(onElement, { maxElementBytes = 64 * 1024 * 1024, maxWholeBytes = 256 * 1024 * 1024 } = {}) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let mode = "start";          // start | array | whole | done
  let depth = 0, inStr = false, esc = false, inElem = false;
  let parts = [], partBytes = 0, index = 0;
  const ws = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
  const keep = (bytes) => {
    partBytes += bytes.length;
    if (partBytes > (mode === "whole" ? maxWholeBytes : maxElementBytes)) throw new SplitError("element_too_large");
    parts.push(bytes);
  };
  const take = () => {
    const all = new Uint8Array(partBytes);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    parts = []; partBytes = 0;
    try { return decoder.decode(all); } catch { throw new SplitError("invalid_utf8"); }
  };
  return {
    push(buf) {
      if (mode === "whole") { keep(buf.slice()); return; }
      let segStart = inElem ? 0 : -1;
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (mode === "start") {
          if (ws(b) || b === 0xef || b === 0xbb || b === 0xbf) continue; // whitespace, UTF-8 BOM
          if (b === 0x5b) { mode = "array"; depth = 1; continue; }
          if (b === 0x7b) { mode = "whole"; keep(buf.slice(i)); return; }
          throw new SplitError("unsupported_root");
        }
        if (mode === "done") { if (ws(b)) continue; throw new SplitError("trailing_data"); }
        if (!inElem) {
          if (ws(b) || b === 0x2c) continue;
          if (b === 0x5d) { mode = "done"; depth = 0; continue; }
          if (b === 0x7b || b === 0x5b) { inElem = true; segStart = i; depth = 2; continue; }
          throw new SplitError("unsupported_element");
        }
        if (inStr) {
          if (esc) esc = false;
          else if (b === 0x5c) esc = true;
          else if (b === 0x22) inStr = false;
          continue;
        }
        if (b === 0x22) inStr = true;
        else if (b === 0x7b || b === 0x5b) depth++;
        else if (b === 0x7d || b === 0x5d) {
          depth--;
          if (depth === 1) {
            keep(buf.subarray(segStart, i + 1));
            inElem = false; segStart = -1;
            onElement(take(), index++);
          }
        }
      }
      if (inElem && segStart >= 0) keep(buf.slice(segStart));
    },
    end() {
      if (mode === "whole") { onElement(take(), index++); mode = "done"; return { elements: index, root: "object" }; }
      if (mode === "start") throw new SplitError("empty");
      if (mode !== "done") throw new SplitError("truncated_json");
      return { elements: index, root: "array" };
    },
  };
}

// ---------------------------------------------------------------------------
// Text handling: exact, except what PostgreSQL cannot store.
// ---------------------------------------------------------------------------
export function storableText(v, notes) {
  if (typeof v !== "string" || v === "") return null;
  let s = v;
  if (s.includes("\u0000")) { s = s.replace(/\u0000/g, ""); notes.nul_removed = (notes.nul_removed || 0) + 1; }
  LONE_SURROGATE.lastIndex = 0;
  if (LONE_SURROGATE.test(s)) { LONE_SURROGATE.lastIndex = 0; s = s.replace(LONE_SURROGATE, "�"); notes.unicode_repaired = (notes.unicode_repaired || 0) + 1; }
  if (s.length > MAX_TEXT) {
    const cps = Array.from(s);
    if (cps.length > MAX_TEXT) { s = cps.slice(0, MAX_TEXT).join(""); notes.truncated = (notes.truncated || 0) + 1; }
  }
  return s === "" ? null : s;
}

const present = (s) => typeof s === "string" && s.trim() !== "";
const rawString = (v) => (typeof v === "string" ? v : null);

/** The artist's name and mbid in either exporter form. */
function artistOf(a) {
  if (typeof a === "string") return { name: a, mbid: null };
  if (!a || typeof a !== "object") return { name: null, mbid: null };
  return { name: rawString(a.name) ?? rawString(a["#text"]), mbid: rawString(a.mbid) };
}

const isNowPlaying = (item) => {
  const np = item?.["@attr"]?.nowplaying;
  return np === true || np === "true";
};

/**
 * Classify one track entry of a page.
 * -> { nowPlaying: true } | { invalid: code } | { row, canonical, mbids, repaired }
 */
export function normalizeScrobble(item, { now = Date.now(), notes = {} } = {}) {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return { invalid: "not_an_object" };
  if (isNowPlaying(item)) return { nowPlaying: true, dated: item.date != null };
  const utsRaw = item.date?.uts;
  if (utsRaw == null) return { invalid: "missing_date" };
  const uts = typeof utsRaw === "number" ? utsRaw : (typeof utsRaw === "string" && /^\d{1,11}$/.test(utsRaw) ? Number(utsRaw) : NaN);
  if (!Number.isSafeInteger(uts)) return { invalid: "bad_date" };
  const ms = uts * 1000;
  if (ms < MIN_TS || ms > now + 86_400_000) return { invalid: "date_out_of_range" };

  const artist = artistOf(item.artist);
  const trackRaw = rawString(item.name);
  const albumRaw = item.album && typeof item.album === "object" ? rawString(item.album["#text"]) : rawString(item.album);
  const albumMbidRaw = item.album && typeof item.album === "object" ? rawString(item.album.mbid) : null;
  const trackMbidRaw = rawString(item.mbid);

  const mbids = {};
  for (const [k, v] of [["track", trackMbidRaw], ["artist", artist.mbid], ["album", albumMbidRaw]]) {
    if (v == null || v === "") continue;
    if (MBID.test(v)) mbids[k] = v;
    else notes.mbid_invalid = (notes.mbid_invalid || 0) + 1;
  }
  const uri = Object.keys(mbids).length ? `mbid:${Object.entries(mbids).map(([k, v]) => `${k}=${v}`).join(";")}` : null;

  const a = storableText(artist.name, notes), t = storableText(trackRaw, notes), al = storableText(albumRaw, notes);
  const row = {
    ts: new Date(ms).toISOString(), ts_basis: "start",
    content: present(a) && present(t) ? "music" : "unknown",
    ms_played: null, artist: a, track: t, album: al, uri,
  };
  const canonical = JSON.stringify([uts, artist.name, artist.mbid, trackRaw, trackMbidRaw, albumRaw, albumMbidRaw]);
  return { row, canonical, mbids };
}

async function webSha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

const fold = (s) => String(s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

/**
 * An accumulating parser: feed it the pages of ONE export, then finish().
 *   const p = createLastfmParser();
 *   p.beginFile({ sha256, bytes });  p.addPage(obj) / p.invalidPage();  ...
 *   const { rows, chunks, manifest, manifestHash, report } = await p.finish();
 */
export function createLastfmParser({ chunkSize = CHUNK_SIZE, declaredComplete = false, now = Date.now(), sha256Hex = webSha256Hex } = {}) {
  if (!(chunkSize >= 1 && chunkSize <= 1000)) throw new Error("chunkSize must be 1..1000");
  const notes = {};
  const report = {
    parserVersion: PARSER_VERSION, source: SOURCE, options: { declaredComplete },
    files: { accepted: 0, bytes: 0 },
    pages: { total: 0, invalid: 0, empty: 0, numbered: 0, distinctNumbers: 0, duplicateNumbers: 0, missingNumbers: 0,
      declaredTotalPages: null, perPage: null },
    declaredScrobbles: { min: null, max: null },
    entries: { total: 0, nowPlaying: 0, nowPlayingWithDate: 0, dated: 0, invalid: 0, invalidReasons: {} },
    records: { uploaded: 0, music: 0, unknownMetadata: 0 },
    metadata: { albumMissing: 0, trackMbid: 0, artistMbid: 0, albumMbid: 0, anyMbid: 0 },
    durations: { stated: 0, missing: 0, note: "Last.fm states no play duration; none is estimated." },
    duplicates: { identicalGroups: 0, identicalExtraRecords: 0, pageBoundaryIdentical: 0,
      sameSecondOtherTrack: 0, expectedDuplicateSuspects: 0, policy: "kept: every record is imported; the vault flags suspects for review" },
    notes, unknownFields: {}, byYear: {}, range: { from: null, to: null }, warnings: [], chunks: 0,
  };
  const files = [];
  const parsed = [];
  const pageNumbers = new Map();
  const pageEdges = [];          // [pageNo, firstCanonical, lastCanonical]
  let seq = 0;

  return {
    beginFile({ sha256, bytes }) {
      if (!/^[0-9a-f]{64}$/.test(String(sha256))) throw new Error("beginFile needs the file's sha256");
      files.push({ name: `lastfm-export-${files.length + 1}.json`, sha256, bytes });
      report.files.accepted++;
      report.files.bytes += bytes || 0;
    },
    invalidPage() { report.pages.total++; report.pages.invalid++; },
    addPage(obj) {
      report.pages.total++;
      let page = obj && typeof obj === "object" && !Array.isArray(obj) && obj.recenttracks ? obj.recenttracks : obj;
      if (!page || typeof page !== "object" || Array.isArray(page)) { report.pages.invalid++; return; }
      const attr = page["@attr"] && typeof page["@attr"] === "object" ? page["@attr"] : {};
      const no = /^\d{1,7}$/.test(String(attr.page ?? "")) ? Number(attr.page) : null;
      if (no != null) { report.pages.numbered++; pageNumbers.set(no, (pageNumbers.get(no) || 0) + 1); }
      const tp = /^\d{1,7}$/.test(String(attr.totalPages ?? "")) ? Number(attr.totalPages) : null;
      if (tp != null) report.pages.declaredTotalPages = Math.max(report.pages.declaredTotalPages ?? 0, tp);
      const pp = /^\d{1,5}$/.test(String(attr.perPage ?? "")) ? Number(attr.perPage) : null;
      if (pp != null) report.pages.perPage = Math.max(report.pages.perPage ?? 0, pp);
      const tot = /^\d{1,9}$/.test(String(attr.total ?? "")) ? Number(attr.total) : null;
      if (tot != null) {
        report.declaredScrobbles.min = Math.min(report.declaredScrobbles.min ?? tot, tot);
        report.declaredScrobbles.max = Math.max(report.declaredScrobbles.max ?? tot, tot);
      }
      const items = Array.isArray(page.track) ? page.track : page.track && typeof page.track === "object" ? [page.track] : [];
      if (!items.length) report.pages.empty++;
      let first = null, last = null;
      for (const item of items) {
        report.entries.total++;
        if (item && typeof item === "object" && !Array.isArray(item))
          for (const k of Object.keys(item)) if (!KNOWN_ITEM_FIELDS.has(k)) bump(report.unknownFields, k.slice(0, 60));
        const r = normalizeScrobble(item, { now, notes });
        if (r.nowPlaying) { report.entries.nowPlaying++; if (r.dated) report.entries.nowPlayingWithDate++; continue; }
        if (r.invalid) { report.entries.invalid++; bump(report.entries.invalidReasons, r.invalid); continue; }
        report.entries.dated++;
        parsed.push({ ...r, seq: seq++ });
        if (first == null) first = r.canonical;
        last = r.canonical;
      }
      if (no != null && first != null) pageEdges.push([no, first, last]);
    },
    async finish() {
      // Pages: duplicates and gaps against the declared page count.
      report.pages.distinctNumbers = pageNumbers.size;
      for (const n of pageNumbers.values()) if (n > 1) report.pages.duplicateNumbers += n - 1;
      if (report.pages.declaredTotalPages != null)
        for (let p = 1; p <= report.pages.declaredTotalPages; p++) if (!pageNumbers.has(p)) report.pages.missingNumbers++;
      if (report.pages.duplicateNumbers) report.warnings.push("duplicate_pages");
      if (report.pages.missingNumbers) report.warnings.push("missing_pages");
      if (report.pages.invalid) report.warnings.push("invalid_pages");
      if (report.entries.invalid) report.warnings.push("invalid_entries");
      // A scrobble arriving while the export ran shifts the pages by one: the
      // last record of page p reappears first on page p + 1.
      const byNo = new Map(pageEdges.map((e) => [e[0], e]));
      for (const [no, , lastC] of pageEdges) { const next = byNo.get(no + 1); if (next && next[1] === lastC) report.duplicates.pageBoundaryIdentical++; }

      // Occurrence ordinals over identical records (interchangeable, so keys
      // do not depend on order).
      const groups = new Map();
      for (const p of parsed) { const g = groups.get(p.canonical); if (g) g.push(p); else groups.set(p.canonical, [p]); }
      for (const list of groups.values()) {
        if (list.length > 1) { report.duplicates.identicalGroups++; report.duplicates.identicalExtraRecords += list.length - 1; }
        for (let i = 0; i < list.length; i++) list[i].row.key = (await sha256Hex(`${list[i].canonical}#${i}`)).slice(0, 32);
      }

      const rows = parsed.map((p) => p.row);
      rows.sort((x, y) => (x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
      // Same second, other track; and what the vault will flag (same
      // recording within 30 s: an approximation of its name matching).
      const lastBy = new Map();
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (i > 0 && rows[i - 1].ts === r.ts && (rows[i - 1].artist !== r.artist || rows[i - 1].track !== r.track)) report.duplicates.sameSecondOtherTrack++;
        if (r.content !== "music") continue;
        const k = `${fold(r.artist)}\u0001${fold(r.track)}`;
        const t = Date.parse(r.ts);
        const prev = lastBy.get(k);
        if (prev != null && t - prev < 30_000) report.duplicates.expectedDuplicateSuspects++;
        lastBy.set(k, t);
      }
      for (const p of parsed) {
        const r = p.row;
        if (r.content === "music") report.records.music++; else report.records.unknownMetadata++;
        if (r.album == null) report.metadata.albumMissing++;
        if (p.mbids.track) report.metadata.trackMbid++;
        if (p.mbids.artist) report.metadata.artistMbid++;
        if (p.mbids.album) report.metadata.albumMbid++;
        if (r.uri) report.metadata.anyMbid++;
        bump(report.byYear, r.ts.slice(0, 4));
      }
      report.durations.missing = rows.length;
      report.records.uploaded = rows.length;
      if (rows.length) { report.range.from = rows[0].ts; report.range.to = rows[rows.length - 1].ts; }

      const chunks = [];
      for (let i = 0; i < rows.length; i += chunkSize) {
        const part = rows.slice(i, i + chunkSize);
        chunks.push({ no: chunks.length, rows: part, hash: await sha256Hex(part.map((r) => r.key).join("")) });
      }
      report.chunks = chunks.length;
      report.identity = distinctIdentity(rows);
      const manifest = { parser: PARSER_VERSION, options: { includePrivate: false, keepCountry: false }, chunkSize,
        files: files.map(({ name, sha256, bytes }, i) => ({ name, sha256, records: i === 0 ? report.entries.total : undefined, bytes }))
          .map((f) => JSON.parse(JSON.stringify(f))) };
      const manifestHash = await manifestHashOf(chunkSize, files.map((f) => f.sha256), sha256Hex);
      return { rows, chunks, manifest, manifestHash, report, declaredComplete };
    },
  };
}

/** The batch identity: parser version, source, chunk size and the files' hashes (not their names). */
export function manifestHashOf(chunkSize, fileHashes, sha256Hex = null) {
  const text = JSON.stringify([PARSER_VERSION, SOURCE, chunkSize, [...fileHashes].sort()]);
  return sha256Hex ? sha256Hex(text) : webSha256Hex(text);
}

/** Distinct identities the vault will intern (upper bounds; for the capacity estimate). */
export function distinctIdentity(rows) {
  const st = new Set(), rec = new Set(), art = new Set();
  let uriBytes = 0;
  for (const r of rows) {
    const s = JSON.stringify([r.artist, r.track, r.album, r.uri]);
    if (!st.has(s)) { st.add(s); uriBytes += r.uri ? r.uri.length : 0; }
    if (r.content === "music") { const a = fold(r.artist); art.add(a); rec.add(`${a}\u0001${fold(r.track)}`); }
  }
  return { sourceTracks: st.size, recordings: rec.size, artists: art.size, uriBytes };
}

/**
 * Convenience for tests and the browser: parse in-memory files.
 * files: [{ text } | { bytes } | { data }]  (one export; usually one file)
 */
export async function parseLastfmExport(files, opts = {}) {
  const sha = opts.sha256Hex || webSha256Hex;
  const p = createLastfmParser({ ...opts, sha256Hex: sha });
  for (const f of files) {
    const bytes = f.bytes ?? new TextEncoder().encode(f.text ?? JSON.stringify(f.data));
    p.beginFile({ sha256: await bytesSha256(bytes, opts.sha256Bytes), bytes: bytes.length });
    const s = createJsonArraySplitter((text) => {
      let obj;
      try { obj = JSON.parse(text); } catch { p.invalidPage(); return; }
      p.addPage(obj);
    });
    s.push(bytes);
    s.end();
  }
  return p.finish();
}

async function bytesSha256(bytes, impl) {
  if (impl) return impl(bytes);
  const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
