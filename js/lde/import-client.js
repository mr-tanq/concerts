// import-client.js — LDE.2a resumable, chunked upload of parsed rows into the
// Listening Vault. Transport-agnostic: a transport is
//   { call(fn: string, args: object) => Promise<any> }
// calling the public.lde_* RPCs by name with named arguments. The browser
// uses postgrestTransport (an owner session); tests use a psql transport
// against an isolated cluster.
//
// Behaviour:
//   * lde_import_begin is idempotent on the manifest hash, so re-running
//     after an interruption resumes the same batch;
//   * only chunks the server reports missing are sent;
//   * capacity is checked before starting and every `capacityEvery` chunks;
//   * nothing about the rows is logged: progress callbacks receive counts.

export class ImportStopped extends Error {
  constructor(code, detail = {}) { super(code); this.code = code; this.detail = detail; }
}

/** Errors worth retrying: a network failure (no code) or the server's edge (5xx, 429, 408); never an lde_* refusal. */
export function isTransient(e) {
  const code = String(e?.code || "");
  if (code === "") return true;
  return /^http_(5\d\d|429|408)$/.test(code);
}

export async function importParsed(parsed, transport, {
  source = "spotify_extended", commit = true, capacityEvery = 25, onProgress = () => {}, signal,
  declaredComplete = false, maxChunks = Infinity, retries = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  // Idempotent calls (begin, status, put_chunk, commit) may be retried after a
  // transient failure: a replayed chunk is a server-side no-op.
  const call = async (fn, args) => {
    for (let attempt = 0; ; attempt++) {
      try { return await transport.call(fn, args); } catch (e) {
        if (attempt >= retries || !isTransient(e) || signal?.aborted) throw e;
        await sleep(Math.min(30_000, 1000 * 2 ** attempt));
      }
    }
  };
  const cap = await call("lde_capacity_status", {});
  if (cap.status === "stop" || cap.status === "critical") throw new ImportStopped("lde_capacity_stop", { capacity: cap });

  const begin = await call("lde_import_begin", {
    p_source: source, p_parser_version: parsed.manifest.parser, p_manifest: parsed.manifest,
    p_manifest_sha256: parsed.manifestHash, p_rows_expected: parsed.rows.length,
    p_chunks_expected: parsed.chunks.length, p_options: {
      include_private: parsed.manifest.options.includePrivate, keep_country: parsed.manifest.options.keepCountry,
      ...(declaredComplete ? { declared_complete: true } : {}),
    },
  });
  const batch = begin.batch_id;
  if (begin.status === "committed") return { batch, status: "committed", already: true, sent: 0, inserted: 0, existing: 0 };
  if (begin.status !== "staging") throw new ImportStopped("lde_batch_not_staging", { status: begin.status });

  const status = await call("lde_import_status", { p_batch: batch });
  const missing = new Set(status.missing_chunks);
  let sent = 0, inserted = 0, existing = 0;
  onProgress({ phase: "upload", batch, resumed: begin.resumed, total: parsed.chunks.length, done: parsed.chunks.length - missing.size });
  for (const chunk of parsed.chunks) {
    if (!missing.has(chunk.no)) continue;
    // Bounded runs: stop after maxChunks; the next run resumes from here.
    if (sent >= maxChunks) return { batch, status: "staging", sent, inserted, existing, remaining: missing.size };
    if (signal?.aborted) throw new ImportStopped("aborted", { batch, sent });
    if (sent > 0 && sent % capacityEvery === 0) {
      const c = await call("lde_capacity_status", {});
      if (c.status === "stop" || c.status === "critical") throw new ImportStopped("lde_capacity_stop", { batch, sent, capacity: c });
    }
    const r = await call("lde_import_put_chunk", { p_batch: batch, p_chunk_no: chunk.no, p_chunk_sha256: chunk.hash, p_rows: chunk.rows });
    sent++; inserted += r.inserted; existing += r.existing;
    missing.delete(chunk.no);
    onProgress({ phase: "upload", batch, total: parsed.chunks.length, done: parsed.chunks.length - missing.size });
  }
  if (!commit) return { batch, status: "staging", sent, inserted, existing };
  const c = await call("lde_import_commit", { p_batch: batch });
  onProgress({ phase: "committed", batch });
  return { batch, status: c.status, sent, inserted, existing, rowsInserted: c.rows_inserted, rowsExisting: c.rows_existing };
}

/** Run a full rebuild with bounded calls (resumable: call again after a failure). */
export async function rebuild(transport, { mode = "auto", onProgress = () => {} } = {}) {
  const start = await transport.call("lde_build_start", { p_mode: mode });
  if (start.noop) return { noop: true, build: start.build_id };
  for (;;) {
    const r = await transport.call("lde_build_step", { p_build: start.build_id });
    onProgress({ phase: "build", done: r.windows_done, total: r.windows_total, gc: !!r.gc });
    if (r.done) break;
  }
  const a = await transport.call("lde_build_activate", { p_build: start.build_id });
  for (;;) { const g = await transport.call("lde_build_gc", { p_max_rows: 20000 }); if (g.done) break; }
  return { build: start.build_id, mode: start.mode, metrics: a.metrics };
}

/**
 * PostgREST transport for an OWNER SESSION (Supabase Auth access token).
 * Never use the relay secrets or the service role key here.
 */
export function postgrestTransport({ url, apiKey, accessToken, fetchImpl = globalThis.fetch }) {
  if (!url || !apiKey || !accessToken) throw new Error("postgrestTransport needs url, apiKey and an owner access token");
  return {
    async call(fn, args) {
      if (!/^lde_[a-z_]+$/.test(fn)) throw new Error("only lde_* functions");
      const res = await fetchImpl(`${url.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: { apikey: apiKey, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const text = await res.text();
      if (!res.ok) {
        // Server errors are lde_* codes by design; pass on the code only.
        let code = `http_${res.status}`;
        try { const j = JSON.parse(text); if (/^lde_[a-z_]+$/.test(j.message)) code = j.message; } catch { /* keep http code */ }
        throw new ImportStopped(code);
      }
      return text ? JSON.parse(text) : null;
    },
  };
}
