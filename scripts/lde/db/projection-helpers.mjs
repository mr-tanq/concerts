// Helpers for the LDE.5 projection tests: running a projection through the
// RPCs under PostgREST's statement timeout, inserting SYNTHETIC Companion
// plays the way lde_device_upload stores them, and an independent
// JavaScript oracle of the projection rules. Nothing here reads real data.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { lit } from "./pg-harness.mjs";

/** RPC call as a signed-in owner under the 8 s statement timeout of `authenticated`; returns [result, ms]. */
export function timedCall(c, db, sub, fn, ...args) {
  const t0 = process.hrtime.bigint();
  const out = c.as("authenticated", `set local statement_timeout = '8s';\nselect public.${fn}(${args.join(", ")});`, { db, sub, json: true });
  return [out, Number(process.hrtime.bigint() - t0) / 1e6];
}

/** Start (or resume) and step a projection to the end. `stopAfter` interrupts after that many steps. */
export function project(c, db, sub, tz, { stopAfter = Infinity } = {}) {
  const times = [];
  const [s, ms0] = timedCall(c, db, sub, "lde_projection_start", lit(tz));
  times.push(ms0);
  if (s.noop) return { start: s, run: s.run_id, done: true, times, steps: 0 };
  let r = null, steps = 0;
  while (steps < stopAfter) {
    const [res, ms] = timedCall(c, db, sub, "lde_projection_step", s.run_id);
    times.push(ms); steps++; r = res;
    if (r.done || r.failed) break;
  }
  return { start: s, run: s.run_id, last: r, done: !!r?.done, times, steps };
}

export const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: Math.round(s[Math.floor(s.length / 2)]), p95: Math.round(s[Math.floor(s.length * 0.95)]), max: Math.round(s[s.length - 1]) };
};

/**
 * Insert synthetic Companion plays for an owner exactly as lde_device_upload
 * stores them (ts_basis 'start', start_est = start, private_session unknown,
 * the device's UTC offset in companion_observations). Run as postgres.
 * plays: [{ key (32 hex), ts (start, ISO), ms, artist, track, album, off, seq }]
 */
export function insertCompanion(c, db, ownerId, plays, seed = "companion") {
  const j = lit(JSON.stringify(plays));
  const o = lit(ownerId);
  const st = "decode(md5(p.artist || chr(31) || p.track || chr(31) || coalesce(p.album, '')), 'hex')";
  c.sql(`do $$
declare bid bigint; o uuid := ${o}; j jsonb := ${j}::jsonb;
begin
  insert into lde.owner_state (owner_id) values (o) on conflict do nothing;
  insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, rows_expected, chunks_expected,
                                  rows_received, rows_inserted, status, committed_at)
  values (o, 'companion', 'synthetic-1', sha256(convert_to(${lit(seed)}, 'UTF8')), '{}', jsonb_array_length(j), 1,
          jsonb_array_length(j), jsonb_array_length(j), 'committed', now())
  returning id into bid;
  insert into lde.artists (owner_id, display_name, norm_key)
  select distinct on (lde.norm_text(p.artist)) o, p.artist, lde.norm_text(p.artist)
  from jsonb_to_recordset(j) p(artist text) order by lde.norm_text(p.artist), p.artist
  on conflict (owner_id, norm_key) do nothing;
  insert into lde.recordings (owner_id, artist_id, title, norm_key, work_key)
  select distinct on (a.id, lde.norm_text(p.track)) o, a.id, p.track, lde.norm_text(p.track), lde.work_key(lde.norm_text(p.track))
  from jsonb_to_recordset(j) p(artist text, track text) join lde.artists a on a.owner_id = o and a.norm_key = lde.norm_text(p.artist)
  order by a.id, lde.norm_text(p.track), p.track
  on conflict (owner_id, artist_id, norm_key) do nothing;
  insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, recording_id)
  select distinct on (${st}) o, 'companion', ${st}, p.artist, p.track, p.album, r.id
  from jsonb_to_recordset(j) p(artist text, track text, album text)
  join lde.artists a on a.owner_id = o and a.norm_key = lde.norm_text(p.artist)
  join lde.recordings r on r.owner_id = o and r.artist_id = a.id and r.norm_key = lde.norm_text(p.track)
  order by ${st}
  on conflict (owner_id, source_kind, key_hash) do nothing;
  insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
  select o, bid, 'companion', decode(p.key, 'hex'), s.id, 'music', p.ts, 'start', p.ts, p.ms, null
  from jsonb_to_recordset(j) p(key text, ts timestamptz, ms integer, artist text, track text, album text)
  join lde.source_tracks s on s.owner_id = o and s.source_kind = 'companion' and s.key_hash = ${st};
  insert into lde.companion_observations (observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
  select x.id, o, null, p.seq, 1, p.ts + p.ms * interval '1 millisecond', p.off, 0, 0
  from jsonb_to_recordset(j) p(key text, ts timestamptz, ms integer, off integer, seq bigint)
  join lde.observations x on x.owner_id = o and x.source_kind = 'companion' and x.record_key = decode(p.key, 'hex');
  update lde.owner_state set needs_rebuild = true where owner_id = o;
end $$;`, { db });
}

// ---------------------------------------------------------------------
// Independent oracle (JavaScript): the documented rules, applied to the
// rows as they were given, without the database.
// ---------------------------------------------------------------------

export const norm = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

const fmt = new Map();
/** Local {day, month, year, hour} of an instant: device offset if given, else the IANA zone. */
export function local(tms, tz, offMin = null) {
  let y, m, d, h;
  if (offMin !== null && offMin !== undefined) {
    const x = new Date(tms + offMin * 60_000);
    [y, m, d, h] = [x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate(), x.getUTCHours()];
  } else {
    if (!fmt.has(tz)) fmt.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }));
    const p = Object.fromEntries(fmt.get(tz).formatToParts(new Date(tms)).map((x) => [x.type, x.value]));
    [y, m, d, h] = [Number(p.year), Number(p.month), Number(p.day), Number(p.hour)];
  }
  const pad = (n) => String(n).padStart(2, "0");
  return { year: String(y), month: `${y}-${pad(m)}`, day: `${y}-${pad(m)}-${pad(d)}`, hour: h };
}

/** q1 without stated durations (the synthetic sources state none). */
export function qualify(source, ms, reasonEnd) {
  if (ms === null || ms === undefined) return source === "lastfm_export" ? "source_asserted" : "indeterminate";
  if (ms >= 240000) return "qualified";
  if (ms < 30000) return "not_qualified";
  if (reasonEnd === 1) return "qualified";
  return "indeterminate";
}

/**
 * listens: [{ source, ts (ISO as given), basis, ms, reasonEnd, private, artist, track, off }]
 * (music only, no near-duplicates). Returns the oracle's view of the projection.
 */
export function oracle(listens, tz, { countPrivate = false } = {}) {
  const out = { months: new Map(), entities: new Map(), byHour: Array(24).fill(0), days: new Map(),
    totals: { listens: 0, plays: 0, ms: 0, known: 0, unknown: 0, qualified: 0, source_asserted: 0, indeterminate: 0, not_qualified: 0, private: 0 } };
  for (const l of listens) {
    const t = l.basis === "end" && l.ms !== null ? Date.parse(l.ts) - l.ms : Date.parse(l.ts);
    const loc = local(t, tz, l.source === "companion" ? l.off : null);
    const q = qualify(l.source, l.ms, l.reasonEnd);
    const excluded = l.private === true && !countPrivate;
    const counted = !excluded && (q === "qualified" || q === "source_asserted");
    out.totals.listens++;
    const m = out.months.get(loc.month) || { plays: 0, qualified: 0, source_asserted: 0, indeterminate: 0, not_qualified: 0, private: 0, ms: 0, known: 0, unknown: 0, bySource: {}, activeDays: new Set() };
    out.months.set(loc.month, m);
    m.bySource[l.source] = (m.bySource[l.source] || 0) + (counted ? 1 : 0);
    if (excluded) { m.private++; out.totals.private++; continue; }
    m[q]++; out.totals[q]++;
    if (l.ms !== null) { m.ms += l.ms; m.known++; out.totals.ms += l.ms; out.totals.known++; } else { m.unknown++; out.totals.unknown++; }
    if (!counted) {
      // still part of the entity's listening (skips, indeterminate) but not a play
      addEntity(out, l, loc, q, false);
      continue;
    }
    m.plays++; out.totals.plays++;
    m.activeDays.add(loc.day);
    out.byHour[loc.hour]++;
    out.days.set(loc.day, (out.days.get(loc.day) || 0) + 1);
    addEntity(out, l, loc, q, true);
  }
  return out;
}

function addEntity(out, l, loc, q, counted) {
  const ak = norm(l.artist), tk = `${ak} / ${norm(l.track)}`;
  for (const [kind, key] of [["artist", ak], ["track", tk]]) {
    for (const period of ["all", loc.year, loc.month, loc.day]) {
      const id = `${kind}|${period}|${key}`;
      const e = out.entities.get(id) || { kind, period, key, plays: 0, ms: 0, firstDay: null };
      out.entities.set(id, e);
      if (l.ms !== null) e.ms += l.ms;
      if (counted) { e.plays++; if (!e.firstDay || loc.day < e.firstDay) e.firstDay = loc.day; }
    }
  }
}

/** Entities of one kind and period ("all", "YYYY", "YYYY-MM", "YYYY-MM-DD"). */
export const entitiesOf = (o, kind, period) => [...o.entities.values()].filter((e) => e.kind === kind && e.period === period);

/** Ranking order used by lde_top: plays desc, measured ms desc, key (C collation). */
export function rank(entities, limit) {
  return [...entities].filter((e) => e.plays > 0)
    .sort((a, b) => b.plays - a.plays || b.ms - a.ms || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit);
}

export function longestStreak(days) {
  const ds = [...days].sort();
  let best = 0, cur = 0, prev = null;
  for (const d of ds) {
    const t = Date.parse(`${d}T00:00:00Z`);
    cur = prev !== null && t - prev === 86_400_000 ? cur + 1 : 1;
    best = Math.max(best, cur); prev = t;
  }
  return best;
}

/**
 * Planner cost of an RPC call as a signed-in owner: the highest estimated
 * total cost of any statement it runs (auto_explain, nested statements
 * included, nothing executed twice). Used to keep every projection call
 * below jit_above_cost, so a server with JIT enabled never compiles one.
 * Returns { cost, statement } of the most expensive statement.
 */
export function planCost(c, db, sub, fn, ...args) {
  const claims = JSON.stringify({ sub, role: "authenticated" });
  const sql = `load 'auto_explain';
set auto_explain.log_min_duration = 0;
set auto_explain.log_nested_statements = on;
set auto_explain.log_format = 'json';
set client_min_messages = log;
select set_config('request.jwt.claims', ${lit(claims)}, false) \\g /dev/null
select public.${fn}(${args.join(", ")}) \\g /dev/null
`;
  const r = spawnSync(path.join(c.bin, "psql"), ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", c.dir, "-p", c.port, "-U", "postgres", "-d", db],
    { input: sql, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${fn}: ${r.stderr.split("\n").find((l) => l.includes("ERROR")) || r.status}`);
  let best = { cost: 0, statement: null };
  for (const m of r.stderr.matchAll(/"Query Text": "((?:[^"\\]|\\.)*)",\s*"Plan": \{[^{]*?"Total Cost": ([\d.]+)/g)) {
    const cost = Number(m[2]);
    if (cost > best.cost) best = { cost, statement: JSON.parse(`"${m[1]}"`).replace(/\s+/g, " ").slice(0, 160) };
  }
  return best;
}
