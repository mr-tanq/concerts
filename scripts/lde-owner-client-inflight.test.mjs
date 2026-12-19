// Synthetic owner sessions and RPC responses only; no real network or storage.
import test from "node:test";
import assert from "node:assert/strict";
import { createOwnerClient } from "../js/lde/owner-client.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const P1 = { build_id: 7, projection_run_id: 3, projection_hash: "synthetic-h3" };
const P2 = { build_id: 7, projection_run_id: 4, projection_hash: "synthetic-h4" };

function controlledClient() {
  let owner = "synthetic-owner", epoch = 1;
  const listeners = [];
  const auth = {
    ownerId: () => owner,
    epoch: () => epoch,
    getAccessToken: async () => `synthetic-token-${epoch}`,
    onChange: fn => { listeners.push(fn); return () => {}; },
  };
  const requests = [];
  const client = createOwnerClient({
    auth, url: "https://example.invalid", anonKey: "synthetic-key",
    fetch: (url, init) => new Promise((resolve, reject) => {
      requests.push({
        url, args: JSON.parse(init.body), bearer: init.headers.Authorization,
        resolve: (value = { meta: P1 }) => resolve({ ok: true, json: async () => value }),
        reject,
      });
    }),
  });
  return { client, requests, changeSession(nextOwner) {
    owner = nextOwner; epoch++;
    for (const listener of listeners) listener(owner);
  }};
}

test("concurrent identical projection-bound reads share one request and keep the cache", async () => {
  const { client, requests } = controlledClient();
  const calls = Array.from({ length: 10 }, () => client.top("artist", "all", 500, { projection: { ...P1 } }));
  await tick();
  const response = { meta: P1, items: [{ name: "Synthetic artist", plays: 4 }] };
  for (const req of requests) req.resolve(response);
  const values = await Promise.all(calls);
  assert.equal(requests.length, 1, "ten overlapping callers, one RPC");
  assert.ok(values.every(value => JSON.stringify(value) === JSON.stringify(response)));
  assert.deepEqual(await client.top("artist", "all", 500, { projection: P1 }), response);
  assert.equal(requests.length, 1, "subsequent read still uses the normal cache");
  assert.equal(client.cachedEntries, 1);
});

test("different arguments, ranking orders and projection expectations do not share requests", async () => {
  const { client, requests } = controlledClient();
  const calls = [
    client.top("artist", "all", 500, { projection: P1 }),
    client.top("artist", "all", 500, { projection: P2 }),
    client.top("artist", "all", 500),
    client.top("artist", "all", 500, { projection: P1, order: "ms" }),
    client.top("artist", "2026-12", 500, { projection: P1 }),
  ];
  const settled = Promise.allSettled(calls);
  await tick();
  for (const req of requests) req.resolve({ meta: P1 });
  const result = await settled;
  assert.equal(requests.length, 5);
  assert.equal(result[1].reason?.code, "projection_mismatch");
  assert.ok(result.filter((_, i) => i !== 1).every(r => r.status === "fulfilled"));
});

test("fresh stats, projection status, history and private discovery reads never coalesce", async () => {
  const { client, requests } = controlledClient();
  const calls = [
    () => client.stats("all", { fresh: true }),
    () => client.status(),
    () => client.history(),
    () => client.similarityEntries(),
    () => client.hiddenSuggestions(),
  ].flatMap(call => [call(), call()]);
  await tick();
  for (const req of requests) req.resolve();
  await Promise.all(calls);
  assert.equal(requests.length, 10);
  assert.equal(client.cachedEntries, 0);
});

test("invalidate detaches old reads and their completion cannot remove a new in-flight entry", async () => {
  const { client, requests } = controlledClient();
  const old = client.stats("year", { projection: P1 });
  await tick();
  const oldRequests = requests.slice();
  client.invalidate();
  const current = client.stats("year", { projection: P1 });
  await tick();
  const currentRequests = requests.slice(oldRequests.length);
  for (const req of oldRequests) req.resolve({ meta: P1, old: true });
  assert.equal((await old).old, true, "existing caller behavior preserved");
  assert.equal(client.cachedEntries, 0, "pre-invalidation result is not cached");
  const joined = client.stats("year", { projection: P1 });
  await tick();
  for (const req of requests.slice(oldRequests.length)) req.resolve({ meta: P1, fresh: true });
  assert.equal((await current).fresh, true);
  assert.equal((await joined).fresh, true);
  assert.equal(currentRequests.length, 1);
  assert.equal(requests.length, 2, "late completion did not detach the new request");
  assert.equal(client.cachedEntries, 1);
});

test("all old waiters are superseded after sign-out and same-owner sign-in", async () => {
  const { client, requests, changeSession } = controlledClient();
  const old = Promise.allSettled([client.stats("year"), client.stats("year")]);
  await tick();
  const oldRequests = requests.slice();
  changeSession(null);
  changeSession("synthetic-owner");
  const current = client.stats("year");
  await tick();
  for (const req of oldRequests) req.resolve({ meta: P1, old: true });
  assert.ok((await old).every(r => r.status === "rejected" && r.reason.code === "superseded"));
  assert.equal(client.cachedEntries, 0);
  for (const req of requests.slice(oldRequests.length)) req.resolve({ meta: P1, signedInAgain: true });
  assert.ok((await current).signedInAgain);
  assert.equal(oldRequests.length, 1, "old waiters shared exactly one request");
  assert.equal(requests.length, 2, "new session did not join the old request");
  assert.notEqual(requests[0].bearer, requests[1].bearer);
});

test("shared failure is not cached and a later read can retry", async () => {
  const { client, requests } = controlledClient();
  const pending = Promise.allSettled([client.coverage(), client.coverage()]);
  await tick();
  const failed = requests.slice();
  for (const req of failed) req.reject(new Error("synthetic offline"));
  assert.ok((await pending).every(r => r.status === "rejected" && r.reason.code === "network"));
  assert.equal(client.cachedEntries, 0);
  const retry = client.coverage();
  await tick();
  for (const req of requests.slice(failed.length)) req.resolve({ meta: P1, recovered: true });
  assert.ok((await retry).recovered);
  assert.equal(failed.length, 1);
  assert.equal(requests.length, 2);
});
