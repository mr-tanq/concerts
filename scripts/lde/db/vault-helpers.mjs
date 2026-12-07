// Helpers for LDE vault tests and benchmarks: RPC calls as a signed-in
// owner, and SYNTHETIC listening rows in the lde_import_put_chunk format.
// Nothing here reads real data.

import { createHash } from "node:crypto";
import { lit } from "./pg-harness.mjs";

export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

/** Deterministic 32-hex record key from any seed. */
export const keyOf = (seed) => sha256hex(`synthetic:${seed}`).slice(0, 32);

/** sha256 over the concatenated row keys, the chunk hash lde_import_put_chunk verifies. */
export const chunkHash = (rows) => sha256hex(rows.map((r) => r.key).join(""));

export function row(seed, over = {}) {
  return {
    key: keyOf(seed), ts: "2024-03-01T12:00:00.000Z", ts_basis: "end", content: "music",
    ms_played: 200000, artist: "Synthetic Artist", track: "Synthetic Track", album: "Synthetic Album",
    uri: null, reason_start: 7, reason_end: 1, skipped: false, shuffle: false, offline: false,
    offline_ts_raw: null, private_session: false, platform: 1, country: null, ...over,
  };
}

/** Owner-session RPC caller bound to one cluster/db/user. */
export function owner(c, db, sub) {
  const call = (fn, ...args) => c.as("authenticated", `select public.${fn}(${args.join(", ")});`, { db, sub, json: true });
  const callError = (fn, ...args) => c.asError("authenticated", `select public.${fn}(${args.join(", ")});`, { db, sub });
  const api = {
    sub, call, callError,
    begin: ({ source = "spotify_extended", manifestHash, rows, chunks, parser = "test-1", options = {} }) =>
      call("lde_import_begin", lit(source), lit(parser), `${lit(JSON.stringify({
        // the server requires the manifest's declared choices to match the options
        options: { includePrivate: options.include_private === true, keepCountry: options.keep_country === true },
        files: [{ name: "synthetic.json" }] }))}::jsonb`,
        lit(manifestHash), rows, chunks, `${lit(JSON.stringify(options))}::jsonb`),
    put: (batch, no, rows, hash = chunkHash(rows)) =>
      call("lde_import_put_chunk", batch, no, lit(hash), `${lit(JSON.stringify(rows))}::jsonb`),
    putError: (batch, no, rows, hash = chunkHash(rows)) =>
      callError("lde_import_put_chunk", batch, no, lit(hash), `${lit(JSON.stringify(rows))}::jsonb`),
    status: (batch) => call("lde_import_status", batch),
    commit: (batch) => call("lde_import_commit", batch),
    rollback: (batch, max = 20000) => call("lde_import_rollback", batch, max),
    summary: () => call("lde_summary"),
    /** Import rows as one batch in chunks of `size` (default 1,000) and commit. */
    importAll(rows, { source, size = 1000, manifestHash = sha256hex(rows.map((r) => r.key).join(",")), options } = {}) {
      const chunks = [];
      for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
      const b = api.begin({ source, manifestHash, rows: rows.length, chunks: chunks.length, options });
      chunks.forEach((ch, i) => api.put(b.batch_id, i, ch));
      api.commit(b.batch_id);
      return b.batch_id;
    },
    /** Full rebuild + activation + garbage collection; returns activation result. */
    rebuild() {
      const s = call("lde_build_start");
      if (s.noop) return { noop: true, build_id: s.build_id };
      for (;;) { const r = call("lde_build_step", s.build_id); if (r.done) break; }
      const a = call("lde_build_activate", s.build_id);
      for (;;) { const g = call("lde_build_gc", 50000); if (g.done) break; }
      return a;
    },
    rollbackAll(batch, max = 20000) {
      for (;;) { const r = api.rollback(batch, max); if (r.done) return r; }
    },
  };
  return api;
}
