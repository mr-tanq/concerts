// LDE privacy guard — runs with the ordinary suite (node --test scripts/*.test.mjs).
//
// The repository is PUBLIC and served by GitHub Pages; Actions logs are
// public too. Private listening history (per-play rows, raw provider
// exports, backups, derived affinity projections) must never land in it.
// This test fails the build when:
//   1. a data/*.json file grows a per-play / personal field that is not on
//      the explicit allowlist of what is public today;
//   2. a provider export or an LDE backup file is present in the tree;
//   3. a workflow references LDE history or projection RPCs or the private
//      DB credentials;
//   4. public site code calls an LDE projection RPC (statistics, Wrapped,
//      affinity): projections stay in the private database until a reviewed
//      private surface exists (docs/lde/PROJECTIONS.md);
//   5. .gitignore stops ignoring LDE backups and exports.
//
// Adding to the allowlist is a deliberate, reviewed privacy decision
// (see docs/lde/PUBLIC_SNAPSHOT_PRIVACY.md).

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");

// Field names that identify a single play, a raw provider export record, a
// device/network identity, or an LDE internal row.
const SENSITIVE_KEY = /^(playedAt|played_at|ts|ms_played|msPlayed|endTime|uts|date_uts|timestamp|scrobbles?|listens?|plays|ip_addr|ip_addr_decrypted|user_agent_decrypted|conn_country|username|spotify_track_uri|spotify_episode_uri|incognito_mode|offline|offline_timestamp|skipped|shuffle|reason_start|reason_end|record_key|observations?|listen_evidence|listen_id|affinity_score|affinityScore|plays_last_year|years_active|projection_hash|listening_ms_measured)$/;

// What is public today, by JSON path ("*" = dynamic key). Each entry is a
// known, bounded exposure documented in PUBLIC_SNAPSHOT_PRIVACY.md.
const ALLOWED = new Map([
  ["data/identity.json", { paths: new Set(["$.recentTracks[].playedAt"]), maxPerPath: 50 }],
  ["data/planned.json", { paths: new Set(["$.concerts[].schedule.support[].endTime", "$.concerts[].schedule.main.sets[].endTime"]) }],
]);

// LDE.5 projection RPCs: private statistics, Wrapped and concert affinity.
const PROJECTION_RPC = /\blde_(projection|stats|top|habits|discovery|coverage_report|wrapped|affinity|weekly|listening_history|similarity|artist_tracks)\w*/i;

const DYNAMIC_PARENT = /(artists|weeks|overall|counts|counts\.\*|byArtist|byWeek|byMonth|byYear)$/i;

function walkFiles(dir, pred, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, pred, out);
    else if (pred(e.name, p)) out.push(p);
  }
  return out;
}

export function sensitivePaths(json) {
  const hits = new Map();
  (function walk(v, p) {
    if (Array.isArray(v)) { for (const x of v) walk(x, `${p}[]`); return; }
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      // Keys of a name-keyed map (artist names, week dates) are data, not
      // field names: an artist called "Evidence" is not an evidence field.
      const dynamic = /^[\d-]+$/.test(k) || DYNAMIC_PARENT.test(p);
      const np = dynamic ? `${p}.*` : `${p}.${k}`;
      if (!dynamic && SENSITIVE_KEY.test(k)) hits.set(np, (hits.get(np) || 0) + 1);
      walk(x, np);
    }
  })(json, "$");
  return hits;
}

test("public data files expose no per-play or personal fields beyond the allowlist", () => {
  const files = walkFiles(path.join(ROOT, "data"), (n) => n.endsWith(".json"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const hits = sensitivePaths(JSON.parse(readFileSync(file, "utf8")));
    const allow = ALLOWED.get(rel);
    for (const [p, n] of hits) {
      assert.ok(allow?.paths.has(p), `${rel}: field ${p} looks like private listening data; see docs/lde/PUBLIC_SNAPSHOT_PRIVACY.md`);
      if (allow.maxPerPath) assert.ok(n <= allow.maxPerPath, `${rel}: ${p} has ${n} entries (cap ${allow.maxPerPath})`);
    }
  }
});

test("the guard itself detects a per-play history", () => {
  const leak = { history: [{ ts: "2024-01-01T00:00:00Z", ms_played: 1000, master_metadata_track_name: "x" }] };
  assert.deepEqual([...sensitivePaths(leak).keys()].sort(), ["$.history[].ms_played", "$.history[].ts"]);
  assert.equal(sensitivePaths({ artists: { mum: { name: "múm", weeks: { "2008-11-23": 3 } } } }).size, 0);
});

test("no provider export, LDE backup or import report is in the tree", () => {
  const BAD = /(^Streaming_History_(Audio|Video)_.*\.json$|^StreamingHistory.*\.json$|^endsong_?\d*\.json$|^my_spotify_data.*\.zip$|\.ldebak(\.manifest\.json)?$|^lde-import-report.*\.json$|^scrobbles.*\.(csv|json)$)/i;
  const found = walkFiles(ROOT, (n) => BAD.test(n)).map((f) => path.relative(ROOT, f))
    .filter((f) => !f.startsWith("scripts/lde/fixtures/") && !f.startsWith("tests/fixtures/lde/"));
  assert.deepEqual(found, []);
});

test("workflows never touch LDE history or the private database credentials", () => {
  const dir = path.join(ROOT, ".github/workflows");
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = readFileSync(path.join(dir, f), "utf8");
    assert.doesNotMatch(text, /\blde_(import|export|build|delete|listen|observation)\w*/i, `${f} references an LDE history RPC`);
    assert.doesNotMatch(text, PROJECTION_RPC, `${f} references an LDE projection RPC`);
    assert.doesNotMatch(text, /LDE_DATABASE_URL|LDE_BACKUP_PASSPHRASE|SUPABASE_SERVICE_ROLE|SUPABASE_DB_URL/, `${f} references private DB credentials`);
  }
});

// LDE.6: the one reviewed module that may read projections in the browser,
// as the signed-in owner, read-only.
const OWNER_CLIENT = "js/lde/owner-client.js";
const OWNER_CLIENT_RPCS = ["lde_artist_tracks_around", "lde_coverage_report", "lde_decide", "lde_decision_revoke", "lde_listening_history", "lde_projection_status", "lde_similarity_hidden_read", "lde_similarity_hide", "lde_similarity_read", "lde_stats", "lde_top", "lde_weekly_artist_series", "lde_wrapped"];

test("public site code never calls an LDE projection RPC (statistics, Wrapped, affinity), except the reviewed owner client", () => {
  const files = [...walkFiles(path.join(ROOT, "js"), (n) => /\.(m?js|html)$/.test(n)),
    ...["index.html", "sw.js", "mirror-android-debug.html"].map((f) => path.join(ROOT, f)),
    ...readdirSync(path.join(ROOT, "scripts")).filter((n) => /\.m?js$/.test(n) && !/\.test\.m?js$/.test(n)).map((n) => path.join(ROOT, "scripts", n))];
  assert.ok(files.some((f) => path.relative(ROOT, f) === OWNER_CLIENT), "the owner client exists");
  for (const f of files) {
    if (path.relative(ROOT, f) === OWNER_CLIENT) continue;
    assert.doesNotMatch(readFileSync(f, "utf8"), PROJECTION_RPC, path.relative(ROOT, f));
  }
  // The owner client names exactly the reviewed reads and the typed private
  // visibility write: no projection start/step, affinity or history mutations.
  const client = readFileSync(path.join(ROOT, OWNER_CLIENT), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...new Set(client.match(/\blde_[a-z_]+/g))].sort(), OWNER_CLIENT_RPCS);
  // ... and the guard recognises them.
  for (const rpc of ["lde_projection_start", "lde_stats", "lde_top", "lde_habits", "lde_discovery", "lde_coverage_report", "lde_wrapped", "lde_affinity_projection", "lde_weekly_artist_series", "lde_listening_history", "lde_artist_tracks_around"])
    assert.match(`rpc("${rpc}")`, PROJECTION_RPC, rpc);
});

test(".gitignore keeps backups and raw exports out of the repository", () => {
  const ignore = readFileSync(path.join(ROOT, ".gitignore"), "utf8").split("\n").map((l) => l.trim());
  for (const pattern of ["*.ldebak", "*.ldebak.manifest.json", "/backups/", "/private-imports/", "Streaming_History_*.json", "lde-import-report*.json"])
    assert.ok(ignore.includes(pattern), `.gitignore must contain ${pattern}`);
});

// ---------------------------------------------------------------------
// LDE.6: the browser's private Listening Vault path (owner session, owner
// client, listening-data layer) is isolated, persists no response and logs
// nothing.
// ---------------------------------------------------------------------
const VAULT_FILES = ["js/lde/owner-auth.js", "js/lde/owner-client.js", "js/lde/device-admin.js", "js/lde/auth-callback.js", "js/lde/owner-browser-state.js",
  ...readdirSync(path.join(ROOT, "js/listening-data")).filter((n) => n.endsWith(".js")).map((n) => `js/listening-data/${n}`)];
const code = (f) => readFileSync(path.join(ROOT, f), "utf8").replace(/^\s*\/\/.*$/gm, "");

test("the vault path persists no private response and logs nothing", () => {
  for (const f of VAULT_FILES) {
    const t = code(f);
    assert.doesNotMatch(t, /\bcaches\.|\bdocument\.cookie\b|console\.(log|info|debug|table|dir)\b/, f);
    if (f !== "js/lde/owner-browser-state.js") assert.doesNotMatch(t, /\bindexedDB\b/, f);
    // localStorage: the flag (a preference), and for the Magic Link the request
    // id (no secret) and the briefly parked one-time code (auth-callback.js).
    if (!["js/listening-data/flags.js", "js/lde/owner-auth.js", "js/lde/auth-callback.js"].includes(f))
      assert.doesNotMatch(t, /\blocalStorage\b/, `${f} must not use localStorage`);
    if (!["js/lde/owner-auth.js", "js/lde/auth-callback.js"].includes(f)) assert.doesNotMatch(t, /\bsessionStorage\b/, `${f} must not use sessionStorage`);
  }
  // The mode flag contains only a preference.
  assert.deepEqual([...code("js/listening-data/flags.js").matchAll(/setItem\(([^,]+),/g)].map((m) => m[1].trim()), ["LDE_FLAG_KEY"]);
  // Tab storage holds only the refresh credential and pending PKCE verifier.
  const auth = code("js/lde/owner-auth.js");
  assert.deepEqual([...auth.matchAll(/setItem\(([^,]+),/g)].map((m) => m[1].trim()), ["OWNER_SESSION_KEY", "PENDING_KEY", "REQUEST_KEY"]);
  assert.match(auth, /storage\.setItem\(PENDING_KEY, JSON\.stringify\(pending\)\)/);
  assert.match(auth, /local\?\.setItem\(REQUEST_KEY, JSON\.stringify\(\{ id, expiresAt \}\)\)/);
  // Shared browser storage holds only the opt-in refresh credential, expiring
  // standalone PKCE verifier and a sign-out revision. No access token or response.
  const browser = code("js/lde/owner-browser-state.js");
  assert.deepEqual([...browser.matchAll(/credentials\.write\(([A-Z_]+),/g)].map((m) => m[1]), ["REMEMBERED_KEY", "STANDALONE_PENDING_KEY"]);
  assert.deepEqual([...browser.matchAll(/writeHint\(([A-Z_]+),/g)].map((m) => m[1]), ["REMEMBERED_KEY", "STANDALONE_PENDING_KEY", "SIGNOUT_KEY"]);
  assert.match(browser, /writeHint\(REMEMBERED_KEY, \{ id, userId, revision \}\)/);
  assert.match(browser, /writeHint\(STANDALONE_PENDING_KEY, \{ id, expiresAt, revision \}\)/);
  assert.match(auth, /const record = \{ userId: session\.user\.id, refreshToken: session\.refresh_token \}/);
  assert.match(auth, /browser\.remember\(\{ \.\.\.record, id, revision \}\)/);
  assert.match(auth, /const pending = \{ id, verifier, expiresAt \}/);
  assert.match(auth, /browser\.savePending\(\{ \.\.\.pending, revision \}\)/);
  assert.doesNotMatch(browser, /access_token|\bfetch\(|\bresponse\b/);
  // The landing page parks only { id, code, expiresAt } under one key, and writes nothing else.
  const cb = code("js/lde/auth-callback.js");
  assert.deepEqual([...cb.matchAll(/\bwrite\(([^,]+), ([^,]+),/g)].map((m) => `${m[1]} ${m[2]}`), ["local HANDOFF_KEY", "local RESULT_KEY"]);
  // The outcome report carries no code or token: the id, a boolean and a fixed error code.
  assert.match(cb, /write\(local, RESULT_KEY, \{ id, ok: ok === true, code: ok \? null : \(ERROR_RE\.test\(code \|\| ""\) \? code : "link_error"\), expiresAt: now\(\) \+ HANDOFF_TTL_MS \}\)/);
  assert.match(cb, /write\(local, HANDOFF_KEY, \{ id, code, expiresAt: now\(\) \+ HANDOFF_TTL_MS \}\)/);
  // Every vault request bypasses the HTTP cache and sends no cookies.
  for (const f of ["js/lde/owner-auth.js", "js/lde/owner-client.js", "js/lde/device-admin.js"]) {
    const t = code(f);
    assert.doesNotMatch(t, /\bfetchFn\([^)]*\?code=|access_token=|refresh_token=/, `${f} puts no token in a URL`);
    assert.match(t, /cache: "no-store"/, f);
    assert.match(t, /credentials: "omit"/, f);
  }
});

test("the owner session is isolated from Spotify, the relay, GitHub and the Companion", () => {
  for (const f of VAULT_FILES)
    assert.doesNotMatch(code(f), /lm_spotify|lm_relay|getReadSecret|spotify-auth|github-api|lm_github|ticket-watch-store|transport_secret|history_write/, f);
  for (const f of ["js/spotify-auth.js", "js/relay-config.js", "js/relay-client.js", "js/github-api.js", "js/mirror.js"])
    assert.doesNotMatch(readFileSync(path.join(ROOT, f), "utf8"), /lm_lde_owner_session|owner-auth|owner-client/, f);
  const android = walkFiles(path.join(ROOT, "android-companion"), (n) => /\.(kt|java|xml)$/.test(n));
  for (const f of android) assert.doesNotMatch(readFileSync(f, "utf8"), /lm_lde_owner_session|auth\/v1\/verify/, path.relative(ROOT, f));
});

test("only the app bridge reaches the owner client; app.js loads the vault code only when the flag is on", () => {
  const importers = walkFiles(path.join(ROOT, "js"), (n) => n.endsWith(".js"))
    .filter((f) => /from\s+["'][^"']*owner-(client|auth)\.js["']|import\(\s*["'][^"']*owner-(client|auth)\.js/.test(readFileSync(f, "utf8")))
    .map((f) => path.relative(ROOT, f)).sort();
  assert.deepEqual(importers, ["js/lde/device-admin.js", "js/lde/owner-client.js", "js/listening-data/app-bridge.js"]);
  const app = readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.deepEqual([...app.matchAll(/from\s+"\.\/listening-data\/([^"]+)"/g)].map((m) => m[1]), ["flags.js"], "statically, only the flag");
  assert.ok([...app.matchAll(/import\("\.\/listening-data\/([^"]+)"\)/g)].every((m) => m[1] === "app-bridge.js"));
  assert.match(app, /if \(ldeMode === "off" \|\| listeningData \|\| !archiveViewData\) return;/, "flag off: the bridge is never loaded");
  assert.doesNotMatch(app, /\blde_[a-z_]+/, "app.js names no vault RPC");
});

test("concert listening presentation reads only the owner vault view; background discovery stays isolated", () => {
  const app = readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.match(app, /const \{ identityData \} = vaultConcertData\(\)/);
  assert.match(app, /listeningWindow\(vaultConcertData\(\)\.timeseriesData/);
  assert.doesNotMatch(app, /counts: archiveViewData\?\.identityData|listeningWindow\(archiveViewData/);
  for (const f of ["js/concert-discovery.js", "js/going-season.js", "scripts/discover-concerts.mjs"])
    assert.doesNotMatch(readFileSync(path.join(ROOT, f), "utf8"), /listening-data|owner-client|lde_/, f);
});

// ---------------------------------------------------------------------
// Companion history activation: the owner's device controls in Settings.
// ---------------------------------------------------------------------
const DEVICE_ADMIN = "js/lde/device-admin.js";
const DEVICE_ADMIN_RPCS = ["lde_device_delete_history", "lde_device_ingest_set", "lde_device_list", "lde_device_pairing_code", "lde_device_revoke"];

test("only the reviewed device admin names a device RPC, and never the phone's own RPCs", () => {
  const files = [...walkFiles(path.join(ROOT, "js"), (n) => /\.(m?js|html)$/.test(n)),
    ...["index.html", "sw.js", "mirror-android-debug.html"].map((f) => path.join(ROOT, f))];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const t = readFileSync(f, "utf8");
    assert.doesNotMatch(t, /\blde_device_(pair|upload)\b/, `${rel}: pairing and uploads belong to the phone`);
    if (rel !== DEVICE_ADMIN) assert.doesNotMatch(t, /\blde_device_\w+/, `${rel} names a device RPC`);
  }
  assert.deepEqual([...new Set(code(DEVICE_ADMIN).match(/\blde_[a-z_]+/g))].sort(), DEVICE_ADMIN_RPCS);
  // Turning ingestion on is guarded locally; the pause is not.
  const t = code(DEVICE_ADMIN);
  assert.match(t, /if \(!ACTIVATION_GATES\.every\(\(g\) => ok\.has\(g\.id\)\)\) throw new DeviceAdminError\("gates_not_attested"\);/);
  assert.match(t, /if \(phrase !== ENABLE_PHRASE\) throw new DeviceAdminError\("confirmation_required"\);/);
  assert.match(t, /rpc\("lde_device_ingest_set", \{ p_enabled: false, p_confirm: null \}\)/);
  // No workflow can pair, upload or change ingestion.
  for (const w of readdirSync(path.join(ROOT, ".github/workflows")))
    assert.doesNotMatch(readFileSync(path.join(ROOT, ".github/workflows", w), "utf8"), /\blde_device_\w+/, w);
});

test("only the app bridge constructs the device admin; Settings imports its constants only", () => {
  const importers = walkFiles(path.join(ROOT, "js"), (n) => n.endsWith(".js"))
    .filter((f) => /from\s+["'][^"']*device-admin\.js["']|import\(\s*["'][^"']*device-admin\.js/.test(readFileSync(f, "utf8")))
    .map((f) => path.relative(ROOT, f)).sort();
  assert.deepEqual(importers, ["js/listening-data/app-bridge.js", "js/listening-data/history-settings.js"]);
  const settings = readFileSync(path.join(ROOT, "js/listening-data/history-settings.js"), "utf8");
  assert.match(settings, /^import \{ ACTIVATION_GATES, ENABLE_PHRASE, DELETE_PHRASE \} from "\.\.\/lde\/device-admin\.js";$/m);
  assert.doesNotMatch(code("js/listening-data/history-settings.js"), /createDeviceAdmin|deviceAdmin\(|fetch\(/);
  // A pairing code is shown, never stored.
  assert.doesNotMatch(code("js/listening-data/history-settings.js"), /Storage|setItem|indexedDB/);
});

// ---------------------------------------------------------------------
// Magic Link (PKCE): the code never stays in the address, never reaches the
// Spotify handler, and no error text from the server is shown.
// ---------------------------------------------------------------------
test("the vault sign-in callback is stripped first, before the Spotify login handler", () => {
  const app = readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const capture = app.indexOf("const vaultCallback = captureVaultAuthCallback();");
  assert.ok(capture > 0, "app.js captures the callback at module start");
  assert.ok(capture < app.indexOf("async function init()") && capture < app.indexOf("initMirror({"), "before init and Mirror (Spotify)");
  assert.ok(app.lastIndexOf("\nimport ", capture) < capture && !/\n(?:const|let|function|async)\b/.test(app.slice(app.indexOf("\n", app.lastIndexOf("\nimport ", capture) + 1), capture).replace(/^\/\/.*$/gm, "")),
    "the first statement after the imports");
  // Only known codes are rendered; the callback handler never shows server text.
  assert.doesNotMatch(app, /error_description/);
  const cb = code("js/lde/auth-callback.js");
  assert.match(cb, /ERROR_RE\.test\(rawError\) \? rawError : "link_error"/);
  assert.match(cb, /history\?\.replaceState/);
  // Spotify's handler is unchanged: it still owns ?code= with state.
  assert.match(readFileSync(path.join(ROOT, "js/spotify-auth.js"), "utf8"), /url\.searchParams\.set\("state", "mirror"\);/);
});

// ---------------------------------------------------------------------
// LDE.6c: Self's Listening history. Reads through the owner client only,
// keeps nothing, and never sends a play from the vault to anyone else.
// ---------------------------------------------------------------------
test("the listening history view reads only through the owner client and makes no other request", () => {
  const f = "js/listening-data/listening-history.js";
  const t = code(f);
  assert.doesNotMatch(t, /^\s*import\b/m, "no imports: the client and auth are injected by the bridge");
  assert.doesNotMatch(t, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\blde_[a-z_]+/, f);
  assert.doesNotMatch(t, /Storage|setItem|indexedDB|caches\./, f);
  assert.match(t, /client\.history\(/);
  // Images: only same-origin (hosted here); never a third party, not even a published snapshot CDN.
  assert.match(t, /isLocalImage\(url, base\) \? new URL\(url, base\)\.href : null/);
  assert.match(t, /return u\.origin === assets\.origin &&/);
  assert.match(t, /u\.pathname\.startsWith\(assets\.pathname\)/);
  assert.match(t, /if \(isLocalImage\(fallback, base\)\) img\.src = new URL\(fallback, base\)\.href/);
  assert.equal((t.match(/<img /g) || []).length, 1, "one image path, behind isLocalImage");
  assert.doesNotMatch(t, /https:\/\/[a-z]/i, "no third-party host named in the view");
  // The bridge is the only importer, and the history method is never cached.
  const importers = walkFiles(path.join(ROOT, "js"), (n) => n.endsWith(".js"))
    .filter((p) => /from\s+["'][^"']*listening-history\.js["']|import\(\s*["'][^"']*listening-history\.js/.test(readFileSync(p, "utf8")))
    .map((p) => path.relative(ROOT, p));
  assert.deepEqual(importers, ["js/listening-data/app-bridge.js"]);
  assert.match(code("js/lde/owner-client.js"), /fn !== "lde_listening_history"/);
  assert.match(code("js/lde/owner-client.js"), /api\.call\("lde_listening_history", \{[^}]*\}, \{ fresh: true \}\)/);
  // app.js: artwork for the history is same-origin only; the snapshot's CDN covers are never used.
  const app = readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const fn = app.slice(app.indexOf("function localHistoryArtwork("), app.indexOf("function renderRealmPanel("));
  assert.ok(fn.length > 0);
  assert.doesNotMatch(fn, /fetch\(|lookup|artwork-lookup|itunes|deezer|audioscrobbler|selfData\(/i);
  assert.match(fn, /thumbnail\(historyArtwork\?\.albums\?\.\[key\]\?\.\[release\]\)/);
  assert.match(fn, /thumbnail\(historyArtwork\?\.artists\?\.\[key\]\) \|\| bundledArtistPhoto\(key\) \|\| artistImages\.get\(key\)/);
  assert.match(app, /fetch\("data\/history-artwork\.json", \{/);
  assert.match(app, /mountListeningHistory\(selfHistoryRoot, \{ el, esc, artworkFor: localHistoryArtwork, coverFor, playSong \}\)/);
  // Covers missing from the bundled set: only through the injected catalogue lookup,
  // only from Apple's artwork hosts or the Cover Art Archive, kept in memory only.
  assert.match(t, /coverFor\(q\)\)\.then\(\(url\) => \(isCatalogueCover\(url\) \? url : null\)/);
  assert.match(t, /\/\^is\\d\{1,2\}-ssl\\\.mzstatic\\\.com\$\/\.test\(u\.hostname\) \|\| u\.hostname === "coverartarchive\.org"/);
});

// ---------------------------------------------------------------------
// LDE.6d: automatic processing runs inside the database (pg_cron). No
// workflow, no published file and no browser code can start, configure or
// observe it; nothing about it is exported anywhere.
// ---------------------------------------------------------------------
test("automatic processing is database-only: no workflow, public file or browser code references it", () => {
  const AUTO = /\blde_auto_\w+|\bauto_tick\b|lde-auto-(process|trim)|lde\.auto_(config|state|log)\b/;
  for (const w of readdirSync(path.join(ROOT, ".github/workflows")))
    assert.doesNotMatch(readFileSync(path.join(ROOT, ".github/workflows", w), "utf8"), AUTO, w);
  const published = [...walkFiles(path.join(ROOT, "js"), (n) => /\.(m?js|html|css)$/.test(n)),
    ...["index.html", "sw.js", "mirror-android-debug.html"].map((f) => path.join(ROOT, f)),
    ...walkFiles(path.join(ROOT, "data"), (n) => /\.(json|js)$/.test(n))];
  for (const f of published) assert.doesNotMatch(readFileSync(f, "utf8"), AUTO, path.relative(ROOT, f));
  // The migration schedules nothing: the job is the owner's separate,
  // explicit step (supabase/ops/lde-auto-schedule.sql).
  const mig = readFileSync(path.join(ROOT, "supabase/migrations/20261211090000_lde6d_auto_processing.sql"), "utf8").replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(mig, /cron\.|create extension/i);
  assert.match(mig, /create procedure lde\.auto_tick\(p_budget_ms integer default 20000\)\s+language plpgsql as/);
});

// ---------------------------------------------------------------------
// LDE.7: Wrapped. Reads only through the injected owner client, keeps
// nothing, and draws only bundled images or generated auras.
// ---------------------------------------------------------------------
test("Wrapped reads only through the owner client, stores nothing, and shows only catalogue covers the app looked up", () => {
  const view = "js/listening-data/wrapped.js";
  const model = "js/listening-data/wrapped-model.js";
  for (const f of [view, model]) {
    const t = readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(t, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\blde_[a-z_]+/, f);
    assert.doesNotMatch(t, /Storage|setItem|indexedDB|caches\.|document\.cookie|console\./, f);
    assert.doesNotMatch(t, /https?:\/\/[a-z]/i, `${f} names no host`);
  }
  assert.doesNotMatch(readFileSync(path.join(ROOT, model), "utf8"), /^\s*import\b/m, "the model is pure");
  const t = code(view);
  assert.deepEqual([...t.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["./wrapped-model.js"], "the client and auth are injected");
  assert.match(t, /client\.wrapped\(null, \{ fresh \}\)/);
  assert.match(t, /client\.coverage\(\{ fresh, projection \}\)/);
  assert.match(t, /client\.wrapped\(year, \{ projection: state\.projection \}\)/);
  // All years: statistics and top lists, bound to the same projection.
  assert.match(t, /client\.stats\("year", opt\)/);
  assert.match(t, /const opt = \{ projection \};/);
  assert.deepEqual([...t.matchAll(/client\.([a-z]+)\(/gi)].map((m) => m[1]).filter((n, i, a) => a.indexOf(n) === i).sort(), ["coverage", "stats", "top", "weeklySeries", "wrapped"]);
  assert.match(t, /client\.weeklySeries\(0, LOYAL_ARTISTS, opt\)/, "the weekly series, bound to the same projection");
  // The history entry that lets "back" close the player carries no data and no URL.
  assert.match(t, /pushState\?\.\(\{ wrapped: true \}, ""\)/);
  assert.doesNotMatch(t, /location\.|replaceState|pushState\?\.\([^)]*,[^)]*,/);
  // One image path, behind isBundledImage (this site's assets/ only).
  assert.equal((t.match(/<img /g) || []).length, 1);
  // A remote cover is set only after isCoverURL (https, the catalogues' image hosts only).
  assert.equal((t.match(/\.src = url;/g) || []).length, 2);
  assert.match(t, /\.then\(\(url\) => \(isCoverURL\(url\) \? url : null\), \(\) => null\)/);
  assert.match(t, /if \(isBundledImage\(url, base\)\) \{/);
  // Sound: one audio source, set only after isPreviewURL (https, Apple's preview host), and only once the owner turned it on.
  assert.equal((t.match(/\.src = /g) || []).length, 3);
  assert.equal((t.match(/a\.src = info\.preview;/g) || []).length, 1);
  assert.match(t, /if \(ask !== soundAsk \|\| closed \|\| !soundOn \|\| !isPreviewURL\(info\?\.preview\)\) return;/);
  assert.match(t, /let soundOn = false,/);
  // The bridge is the only importer of the view; the view is the only importer of the model.
  const importers = (name) => walkFiles(path.join(ROOT, "js"), (n) => n.endsWith(".js"))
    .filter((p) => new RegExp(`from\\s+["'][^"']*${name}["']|import\\(\\s*["'][^"']*${name}`).test(readFileSync(p, "utf8")))
    .map((p) => path.relative(ROOT, p));
  assert.deepEqual(importers("/wrapped\\.js"), ["js/listening-data/app-bridge.js"]);
  assert.deepEqual(importers("/wrapped-model\\.js"), ["js/listening-data/wrapped.js"]);
  // app.js mounts it only with the flag on, with the same same-origin artwork as the history.
  const app = readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const fn = app.slice(app.indexOf("function mountSelfWrapped("), app.indexOf("function localHistoryArtwork("));
  assert.match(fn, /if \(ldeMode === "off"\) return;/);
  assert.match(fn, /mountWrapped\(selfWrappedRoot, \{ el, esc, artworkFor: localHistoryArtwork, coverFor, live: wrappedLiveData,\s+songFor: lookup\.findSongInfo, playSong, countryFor: lookup\.findArtistCountry, home: WRAPPED_HOME \}\)/);
  assert.match(app, /const WRAPPED_HOME = "GR";/);
  // Covers (owner's choice, December 2026): album and song names go to the public catalogues through
  // the app's existing lookup (js/artwork-lookup.js), never from the view itself.
  assert.match(fn, /const coverFor = \(\{ artist, album, track \}\) => \(album \? lookup\.findAlbumArtwork\(\{ artist, album \}\) : lookup\.findArtwork\(\{ artist, track \}\)\);/);
  assert.match(fn, /import\("\.\/artwork-lookup\.js"\)/);
  // The encore gets the concert archive and artist origins the app already shows (public site data), nothing else.
  const liveFn = app.slice(app.indexOf("function wrappedLiveData("), app.indexOf("async function loadHistoryArtwork("));
  assert.match(liveFn, /return \{ concerts: archiveConcerts, origins: archiveViewData\?\.originsData\?\.artists \|\| \{\}, setlists, planned: plannedConcerts \};/);
  assert.doesNotMatch(liveFn, /fetch|listening|ldeClient|localStorage/);
});

 test("similarity write is not callable by public site or workflows",()=>{
  const files=walkFiles(path.join(ROOT,"js"),n=>/\.(m?js|html)$/.test(n));
  for(const f of files)assert.doesNotMatch(readFileSync(f,"utf8"),/\blde_similarity_put\b/,f);
 });

 test("similarity refresh stays inside the private database",()=>{
 const pattern=/\bsimilarity_refresh_tick\b|\b_similarity_fetch\b|\blde\.similarity_refresh_/;
 for(const f of [...walkFiles(path.join(ROOT,"js"),n=>/\.js$/.test(n)),...walkFiles(path.join(ROOT,".github/workflows"),n=>/\.ya?ml$/.test(n))])assert.doesNotMatch(readFileSync(f,"utf8"),pattern,f);
 });

 test("only the typed owner client can change private suggestion visibility",()=>{
 const t=code("js/lde/owner-client.js");
 const read=t.slice(t.indexOf("export const READ_RPCS"),t.indexOf("const ALLOWED"));
 assert.doesNotMatch(read, /"lde_similarity_hide"/);
 assert.match(t, /rpc\("lde_similarity_hide", \{ p_event_id: eventId, p_end_date: endDate, p_hidden: hidden \}, epoch\)/);
 const app=code("js/app.js");
 assert.match(app,/const savedConcert=c\.privateDiscovery\?c\.publicRecord:c;/);
 assert.match(app,/planConcertRemote\(savedConcert\)/);
 assert.match(app,/data\.hideSuggestion\(c\.id,c\.endDate\|\|c\.date,true\)/);
 assert.match(app,/recs=recs\.filter\(r=>!r\.privateDiscovery\)/);
 assert.doesNotMatch(app,/data-private-discovery|mountPrivateDiscovery/);
 });
