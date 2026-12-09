// Companion history activation: the owner's device admin in Settings.
// Owner-only requests, a closed allowlist, the activation gates enforced
// before any request, the emergency pause never blocked, pairing codes
// discarded after a sign-out, bounded deletion. Synthetic responses only,
// against a fake fetch.

import test from "node:test";
import assert from "node:assert/strict";
import { createDeviceAdmin, DEVICE_ADMIN_RPCS, ACTIVATION_GATES, ENABLE_PHRASE, DELETE_PHRASE } from "../js/lde/device-admin.js";

const URL = "https://project.example.invalid";
const KEY = "sb_publishable_test";
const ALL_GATES = ACTIVATION_GATES.map((g) => g.id);

function fakeAuth() {
  let owner = "user-a", epoch = 1;
  return {
    ownerId: () => owner,
    epoch: () => epoch,
    isSignedIn: () => !!owner,
    getAccessToken: async () => (owner ? `access-${owner}-${epoch}` : null),
    onChange: () => () => {},
    signOut() { owner = null; epoch++; },
    signIn(o) { owner = o; epoch++; },
  };
}

function fakeServer(responses = {}) {
  const calls = [];
  const fetch = async (u, init) => {
    const fn = u.slice(u.lastIndexOf("/") + 1);
    const call = { url: u, fn, init, body: JSON.parse(init.body) };
    calls.push(call);
    const r = typeof responses[fn] === "function" ? await responses[fn](call) : responses[fn];
    if (r?.error) return { ok: false, status: r.status || 400, json: async () => ({ message: r.error, details: "secret detail" }) };
    return { ok: true, status: 200, json: async () => r ?? {} };
  };
  return { calls, fetch };
}

const setup = (responses, opts = {}) => {
  const auth = fakeAuth();
  const server = fakeServer(responses);
  return { auth, server, admin: createDeviceAdmin({ auth, fetch: server.fetch, url: URL, anonKey: KEY, ...opts }) };
};

test("the allowlist is the five owner RPCs; the phone's pairing and upload RPCs are not among them", () => {
  assert.deepEqual([...DEVICE_ADMIN_RPCS].sort(), ["lde_device_delete_history", "lde_device_ingest_set", "lde_device_list", "lde_device_pairing_code", "lde_device_revoke"]);
  assert.ok(!DEVICE_ADMIN_RPCS.includes("lde_device_pair"));
  assert.ok(!DEVICE_ADMIN_RPCS.includes("lde_device_upload"));
  assert.ok(Object.isFrozen(DEVICE_ADMIN_RPCS) && Object.isFrozen(ACTIVATION_GATES));
  assert.equal(ACTIVATION_GATES.length, 6);
});

test("requests carry only the owner's bearer token, bypass the cache and send no cookies", async () => {
  const { admin, server } = setup({ lde_device_list: { ingest_enabled: false, pairing_code_expires_at: null, devices: [] } });
  assert.deepEqual(await admin.list(), { ingestEnabled: false, pairingCodeExpiresAt: null, devices: [] });
  const [c] = server.calls;
  assert.equal(c.url, `${URL}/rest/v1/rpc/lde_device_list`);
  assert.equal(c.init.cache, "no-store");
  assert.equal(c.init.credentials, "omit");
  assert.deepEqual(Object.keys(c.init.headers).sort(), ["Authorization", "Content-Type", "apikey"]);
  assert.equal(c.init.headers.Authorization, "Bearer access-user-a-1");
});

test("signed out: nothing is sent", async () => {
  const { admin, server, auth } = setup({});
  auth.signOut();
  for (const p of [admin.list(), admin.pairingCode("Phone"), admin.pause(), admin.revoke("00000000-0000-4000-8000-000000000001")])
    await assert.rejects(p, { code: "signed_out" });
  assert.equal(server.calls.length, 0);
});

test("turning ingestion on is refused locally unless every gate is attested and the phrase matches", async () => {
  const { admin, server } = setup({ lde_device_ingest_set: ({ body }) => ({ ingest_enabled: body.p_enabled }) });
  await assert.rejects(admin.enable(), { code: "gates_not_attested" });
  await assert.rejects(admin.enable({ attested: ALL_GATES.slice(0, -1), phrase: ENABLE_PHRASE }), { code: "gates_not_attested" });
  await assert.rejects(admin.enable({ attested: ALL_GATES, phrase: "enable companion history uploads" }), { code: "confirmation_required" });
  await assert.rejects(admin.enable({ attested: ALL_GATES, phrase: ` ${ENABLE_PHRASE}` }), { code: "confirmation_required" });
  assert.equal(server.calls.length, 0, "no request before the gates");
  assert.deepEqual(await admin.enable({ attested: [...ALL_GATES, "extra"], phrase: ENABLE_PHRASE }), { ingest_enabled: true });
  assert.deepEqual(server.calls.at(-1).body, { p_enabled: true, p_confirm: ENABLE_PHRASE });
});

test("the emergency pause needs no confirmation and no gates", async () => {
  const { admin, server } = setup({ lde_device_ingest_set: ({ body }) => ({ ingest_enabled: body.p_enabled }) });
  assert.deepEqual(await admin.pause(), { ingest_enabled: false });
  assert.deepEqual(server.calls[0].body, { p_enabled: false, p_confirm: null });
});

test("pairing codes: label validated before sending, returned once, never cached", async () => {
  let n = 0;
  const { admin, server } = setup({ lde_device_pairing_code: () => ({ code: `AAAAA-BBBBB-CCCCC-DDDD${n++}`, expires_at: "2026-12-09T12:10:00Z" }) });
  for (const bad of ["", " ", "x".repeat(41), "Phone<script>", "Téléphone", null])
    await assert.rejects(admin.pairingCode(bad), { code: "bad_label" });
  assert.equal(server.calls.length, 0);
  const a = await admin.pairingCode("  Pixel 8 ");
  const b = await admin.pairingCode("Pixel 8");
  assert.equal(a.code, "AAAAA-BBBBB-CCCCC-DDDD0");
  assert.notEqual(a.code, b.code, "every call asks the server");
  assert.deepEqual(server.calls[0].body, { p_label: "Pixel 8" });
  assert.deepEqual(Object.keys(admin).sort(), ["deleteHistory", "enable", "list", "pairingCode", "pause", "revoke"], "no cache or code accessor");
});

test("a pairing code that arrives after a sign-out or a new sign-in is discarded", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { admin, auth } = setup({ lde_device_pairing_code: async () => { await gate; return { code: "AAAAA-BBBBB-CCCCC-DDDDD", expires_at: "2026-12-09T12:10:00Z" }; } });
  const p = admin.pairingCode("Phone");
  auth.signOut();
  auth.signIn("user-a");
  release();
  await assert.rejects(p, { code: "superseded" });
});

test("revoke validates the device id", async () => {
  const { admin, server } = setup({ lde_device_revoke: ({ body }) => ({ device_id: body.p_device, revoked: true }) });
  await assert.rejects(admin.revoke("1; drop table"), { code: "bad_device" });
  assert.equal(server.calls.length, 0);
  const id = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(await admin.revoke(id), { device_id: id, revoked: true });
});

test("server errors surface as codes without the body", async () => {
  const { admin } = setup({
    lde_device_pairing_code: { error: "lde_device_limit" },
    lde_device_list: { error: "something else entirely", status: 500 },
    lde_device_revoke: { error: "lde_not_owner", status: 403 },
  });
  await assert.rejects(admin.pairingCode("Phone"), (e) => e.code === "device_limit" && !/secret/.test(e.message));
  await assert.rejects(admin.list(), { code: "http_500" });
  await assert.rejects(admin.revoke("00000000-0000-4000-8000-000000000001"), { code: "not_owner" });
});

test("deleting uploaded history needs the phrase and repeats until done, bounded", async () => {
  let left = 3;
  const { admin, server } = setup({ lde_device_delete_history: () => (--left > 0 ? { done: false, deleted: 20000 } : { done: true, deleted: 5, needs_rebuild: true, ingest_enabled: false }) });
  await assert.rejects(admin.deleteHistory("delete"), { code: "confirmation_required" });
  assert.equal(server.calls.length, 0);
  const seen = [];
  assert.deepEqual(await admin.deleteHistory(DELETE_PHRASE, { onProgress: (n) => seen.push(n) }), { done: true, deleted: 40005, needsRebuild: true });
  assert.deepEqual(seen, [20000, 40000, 40005]);
  assert.ok(server.calls.every((c) => c.body.p_confirm === DELETE_PHRASE));

  const never = setup({ lde_device_delete_history: { done: false, deleted: 1 } }, { maxDeleteRounds: 4 });
  assert.deepEqual(await never.admin.deleteHistory(DELETE_PHRASE), { done: false, deleted: 4, needsRebuild: false });
  assert.equal(never.server.calls.length, 4);
});

test("a hanging request times out", async () => {
  const auth = fakeAuth();
  const admin = createDeviceAdmin({ auth, url: URL, anonKey: KEY, timeoutMs: 20,
    fetch: (_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
  await assert.rejects(admin.pause(), { code: "timeout" });
});
