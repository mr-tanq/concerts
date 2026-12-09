// Companion history activation, end to end on a real (throwaway) database:
// the Settings device admin (js/lde/device-admin.js) as the signed-in owner,
// and a synthetic phone calling the anon device RPCs the way the Companion
// does. Covers the activation procedure, verification, the emergency pause,
// revocation, owner isolation and deletion. Synthetic plays only.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { psqlTransport } from "../import/psql-transport.mjs";
import { createDeviceAdmin, ACTIVATION_GATES, ENABLE_PHRASE, DELETE_PHRASE } from "../../../js/lde/device-admin.js";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000007a1";
const B = "00000000-0000-4000-8000-0000000007b2";
const T0 = Date.parse("2026-11-01T18:00:00Z");
const ALL_GATES = ACTIVATION_GATES.map((g) => g.id);
const STATUS_SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-history-sync-status.sql"), "utf8");
const PAUSE_SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-history-sync-emergency-pause.sql"), "utf8");
const VERIFY_SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-deploy-verify.sql"), "utf8");
const REVOKE_ALL_SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-history-sync-revoke-all.sql"), "utf8");

function play(i) {
  const start = T0 + i * 240_000;
  return {
    id: randomUUID(), seq: i + 1, source: "spotify_android",
    artist: `Synthetic Artist ${i % 3}`, track: `Synthetic Track ${i}`, album: null, media_id: `spotify:track:syn${i}`,
    duration_ms: 200_000, played_ms: 190_000, start_ms: start, end_ms: start + 195_000,
    utc_offset_min: 60, end_reason: "TRACK_CHANGE", flags: 0,
  };
}

/** The owner signed in to Settings: the device admin's fetch goes to psql as that owner. */
function settingsAs(c, db, sub) {
  const t = psqlTransport(c, db, sub);
  let signedIn = true, epoch = 1;
  const auth = { ownerId: () => (signedIn ? sub : null), epoch: () => epoch, isSignedIn: () => signedIn,
    getAccessToken: async () => (signedIn ? `token-${sub}` : null), onChange: () => () => {} };
  const fetch = async (url, init) => {
    const fn = /\/rest\/v1\/rpc\/(\w+)$/.exec(url)[1];
    try { const value = await t.call(fn, JSON.parse(init.body)); return { ok: true, status: 200, json: async () => value }; }
    catch (e) { return { ok: false, status: 400, json: async () => ({ message: e.code }) }; }
  };
  return { admin: createDeviceAdmin({ auth, fetch, url: "https://vault.example.invalid", anonKey: "k" }), calls: t.calls,
    signOut() { signedIn = false; epoch++; } };
}

/** A synthetic phone: generates its token, pairs with the code, uploads (anon). */
function phone(c, db) {
  const token = randomBytes(32);
  const hash = createHash("sha256").update(token).digest("hex");
  const p = {
    id: null,
    pair: (code) => (p.id = c.as("anon", `select public.lde_device_pair(${lit(code)}, ${lit(hash)});`, { db, json: true }).device_id),
    pairError: (code) => c.asError("anon", `select public.lde_device_pair(${lit(code)}, ${lit(hash)});`, { db }) || "",
    upload: (plays) => c.as("anon", `select public.lde_device_upload(${lit(p.id)}::uuid, ${lit(token.toString("hex"))}, ${lit(JSON.stringify(plays))}::jsonb);`, { db, json: true }),
    uploadError: (plays) => c.asError("anon", `select public.lde_device_upload(${lit(p.id)}::uuid, ${lit(token.toString("hex"))}, ${lit(JSON.stringify(plays))}::jsonb);`, { db }) || "",
  };
  return p;
}

test("Companion history activation through Settings (synthetic)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("activation");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = settingsAs(c, db, A), b = settingsAs(c, db, B);
  const status = () => c.sql(STATUS_SQL, { db, json: true });
  /** lde-deploy-verify.sql: check -> ok. */
  const verify = () => Object.fromEntries(c.sql(`begin read only;\n${VERIFY_SQL}\ncommit;`, { db })
    .split("\n").map((l) => { const [k, ok] = l.split("|"); return [k, ok === "t"]; }));
  const dev = phone(c, db);
  let code;

  await t.test("before activation: off, nothing paired, the status query says so", async () => {
    assert.deepEqual(await a.admin.list(), { ingestEnabled: false, pairingCodeExpiresAt: null, devices: [] });
    const s = status();
    assert.equal(s.owners_with_ingestion_on, 0);
    assert.equal(s.active_devices, 0);
    assert.equal(s.companion_plays, 0);
    assert.equal(verify().lde4b_ingestion_disabled, true);
  });

  await t.test("pairing from Settings: a code, single use; the phone pairs while uploads are still off", async () => {
    ({ code } = await a.admin.pairingCode("Synthetic Phone"));
    assert.match(code, /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/);
    assert.ok((await a.admin.list()).pairingCodeExpiresAt, "the list shows the expiry, never the code");
    assert.doesNotMatch(JSON.stringify(await a.admin.list()), new RegExp(code.slice(0, 5)));
    dev.pair(code);
    assert.match(phone(c, db).pairError(code), /lde_pairing_invalid/, "single use");
    const l = await a.admin.list();
    assert.equal(l.devices.length, 1);
    assert.equal(l.devices[0].label, "Synthetic Phone");
    assert.equal(l.ingestEnabled, false);
    assert.match(dev.uploadError([play(0)]), /lde_device_ingest_disabled/, "paired is not enough");
  });

  await t.test("enabling needs every gate and the phrase; then uploads are accepted and idempotent", async () => {
    await assert.rejects(a.admin.enable({ attested: ALL_GATES.slice(1), phrase: ENABLE_PHRASE }), { code: "gates_not_attested" });
    assert.ok(!a.calls.includes("lde_device_ingest_set"), "refused before the request");
    await a.admin.enable({ attested: ALL_GATES, phrase: ENABLE_PHRASE });
    const batch = [0, 1, 2].map(play);
    assert.equal(dev.upload(batch).accepted, 3);
    const again = dev.upload(batch);
    assert.equal(again.accepted, 0);
    assert.equal(again.duplicate, 3, "a retried batch is acknowledged, not stored twice");
    const s = status();
    assert.equal(s.owners_with_ingestion_on, 1);
    assert.equal(s.active_devices, 1);
    assert.equal(s.companion_plays, 3);
    assert.equal(s.plays_duplicate, 3);
    assert.ok(s.last_upload_at);
    assert.ok(!JSON.stringify(s).includes("Synthetic"), "the status query returns counts, no names");
    // After activation the pre-activation posture check is false by design;
    // every other deployment check stays ok.
    const v = verify();
    assert.equal(v.lde4b_ingestion_disabled, false);
    assert.deepEqual(Object.entries(v).filter(([k, ok]) => !ok && !["lde4b_ingestion_disabled", "ALL"].includes(k)), []);
  });

  await t.test("another owner sees and controls nothing of it", async () => {
    assert.deepEqual((await b.admin.list()).devices, []);
    await assert.rejects(b.admin.revoke(dev.id), { code: "device_not_found" });
    await b.admin.pause();
    assert.equal((await a.admin.list()).ingestEnabled, true, "B's pause is B's own");
  });

  await t.test("emergency pause from Settings: immediate, no confirmation", async () => {
    await a.admin.pause();
    assert.match(dev.uploadError([play(3)]), /lde_device_ingest_disabled/);
    assert.equal(status().owners_with_ingestion_on, 0);
    await a.admin.enable({ attested: ALL_GATES, phrase: ENABLE_PHRASE });
    assert.equal(dev.upload([play(3)]).accepted, 1, "resumes; the phone's outbox would retry what was refused");
  });

  await t.test("emergency pause by SQL (without the web app): ingestion off, phones stay paired, nothing deleted", async () => {
    await a.admin.pairingCode("Pending Phone");
    c.sql(PAUSE_SQL, { db });
    c.sql(PAUSE_SQL, { db });
    assert.match(dev.uploadError([play(4)]), /lde_device_ingest_disabled/);
    let s = status();
    assert.equal(s.owners_with_ingestion_on, 0);
    assert.equal(s.active_devices, 1);
    assert.equal(s.pairing_codes, 0, "a pending code is cleared");
    assert.equal(s.companion_plays, 4, "pausing deletes nothing");
    assert.equal(s.last_ingest_change.action, "device_ingest_off_sql");
    // Resume from Settings, then revoke every phone by SQL.
    await a.admin.enable({ attested: ALL_GATES, phrase: ENABLE_PHRASE });
    assert.equal(dev.upload([play(4)]).accepted, 1, "the refused play is accepted on retry");
    c.sql(REVOKE_ALL_SQL, { db });
    assert.match(dev.uploadError([play(5)]), /lde_device_unauthorized/);
    s = status();
    assert.equal(s.active_devices, 0);
    assert.equal(s.companion_plays, 5);
    // Ingestion is still on here, so the posture check stays false until it is paused too.
    assert.equal(verify().lde4b_ingestion_disabled, false);
    c.sql(PAUSE_SQL, { db });
    assert.equal(verify().lde4b_ingestion_disabled, true, "pause + revoke-all returns to the pre-activation posture");
  });

  await t.test("re-pair and revoke from Settings", async () => {
    const p2 = phone(c, db);
    p2.pair((await a.admin.pairingCode("Second Phone")).code);
    await a.admin.enable({ attested: ALL_GATES, phrase: ENABLE_PHRASE });
    assert.equal(p2.upload([play(6)]).accepted, 1);
    await a.admin.revoke(p2.id);
    assert.match(p2.uploadError([play(7)]), /lde_device_unauthorized/);
    const l = await a.admin.list();
    assert.ok(l.devices.every((d) => d.revoked_at));
  });

  await t.test("a pairing code requested before a sign-out is never returned", async () => {
    const s = settingsAs(c, db, A);
    const p = s.admin.pairingCode("Late Phone");
    s.signOut();
    await assert.rejects(p, { code: "superseded" });
  });

  await t.test("delete uploaded history from Settings: plays gone, uploads off, imports untouched", async () => {
    const r = await a.admin.deleteHistory(DELETE_PHRASE);
    assert.equal(r.done, true);
    assert.equal(r.deleted, 6);
    const s = status();
    assert.equal(s.companion_plays, 0);
    assert.equal(s.owners_with_ingestion_on, 0);
  });
});
