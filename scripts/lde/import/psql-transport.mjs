// psql transport for the LDE import client: calls public.lde_* RPCs as an
// authenticated owner inside an ISOLATED test cluster (pg-harness Cluster).
// Test/benchmark use only; production uses postgrestTransport.

import { lit } from "../db/pg-harness.mjs";

function literal(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("bad number"); return String(v); }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "object") return `${lit(JSON.stringify(v))}::jsonb`;
  return lit(v);
}

export function psqlTransport(cluster, db, sub, { failAfterPuts = Infinity } = {}) {
  let puts = 0;
  return {
    calls: [],
    async call(fn, args) {
      if (!/^lde_[a-z_]+$/.test(fn)) throw new Error("only lde_* functions");
      if (fn === "lde_import_put_chunk" && puts++ >= failAfterPuts) throw new Error("simulated network failure");
      this.calls.push(fn);
      const named = Object.entries(args).map(([k, v]) => `${k} => ${literal(v)}`).join(", ");
      try {
        return cluster.as("authenticated", `select public.${fn}(${named});`, { db, sub, json: true });
      } catch (e) {
        const code = /lde_[a-z_]+/.exec(String(e.stderr || e.message))?.[0] || "sql_error";
        const err = new Error(code); err.code = code; throw err;
      }
    },
  };
}
