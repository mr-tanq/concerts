// "Not music" in the full listening history: confirm, hide the group, undo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountListeningHistory, notMusicKey } from "../js/listening-data/listening-history.js";
import { createOwnerClient } from "../js/lde/owner-client.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const settle = () => new Promise((r) => setTimeout(r, 0));
const play = (id, artist, track, over = {}) => ({ id, t: new Date(Date.parse("2026-12-30T20:00:00Z") - id * 60000).toISOString(),
  day: "2026-12-30", ms_played: 200000, duration_ms: 200000, artist, track, content: "music", source: "companion",
  provisional: "qualified", canonical: { state: "pending" }, ...over });

function mount(items) {
  const handlers = {}, calls = { exclude: [], restore: [] };
  const root = { html: "", innerHTML: "", isConnected: true, appendChild(n) { this.html = n.html; },
    addEventListener(t, fn) { handlers[t] = fn; }, contains: () => true, querySelectorAll: () => [], querySelector: () => null };
  let decision = 500;
  const client = {
    async history() { return { items, next_cursor: null }; },
    async excludePlay(id) { calls.exclude.push(id); return { decision_id: ++decision, needs_rebuild: true }; },
    async restorePlay(id) { calls.restore.push(id); return { decision_id: id, revoked: true }; },
  };
  const auth = { isSignedIn: () => true, onChange() {} };
  mountListeningHistory(root, { el: (html) => ({ html }), esc, client, auth, timezone: "UTC", doc: null, now: () => Date.parse("2026-12-31T10:00:00Z") });
  const click = (dataset) => handlers.click({ target: { closest: (sel) => sel.startsWith("button") ? { dataset } : null } });
  return { root, click, calls };
}

test("notMusicKey groups by source and artist, ignoring case and spacing", () => {
  assert.equal(notMusicKey(play(1, "Novibet AllAboutARIS TV", "a")), notMusicKey(play(2, " novibet  allaboutaris tv", "b")));
  assert.notEqual(notMusicKey(play(1, "X", "a")), notMusicKey(play(2, "X", "a", { source: "spotify_extended" })));
  assert.equal(notMusicKey(play(1, null, "Same title")), notMusicKey(play(2, "", "same title")));
});

test("tidy mode: first tap asks, second hides the whole group, Undo restores", async () => {
  const items = [play(1, "Novibet AllAboutARIS TV", "Drooling"), play(2, "MONO", "Oath"), play(3, "novibet allaboutaris tv", "Game day")];
  const { root, click, calls } = mount(items);
  await settle();
  click({ act: "full" }); await settle();
  assert.match(root.html, /Hide plays that aren&#39;t music|Hide plays that aren't music/);
  assert.doesNotMatch(root.html, /data-act="notmusic"/, "no buttons until asked");
  click({ act: "tidy" });
  assert.match(root.html, /data-act="notmusic" data-id="1"/);
  click({ act: "notmusic", id: "1" });
  assert.match(root.html, /Hide 2\?/, "asks before hiding, naming the count");
  assert.equal(calls.exclude.length, 0);
  click({ act: "notmusic", id: "1" }); await settle(); await settle();
  assert.deepEqual(calls.exclude.sort(), [1, 3]);
  assert.doesNotMatch(root.html, /Drooling|Game day/);
  assert.match(root.html, /Oath/, "other artists stay");
  assert.match(root.html, /Hid 2 plays of Novibet AllAboutARIS TV/);
  click({ act: "undo" }); await settle(); await settle();
  assert.deepEqual(calls.restore.sort(), [501, 502]);
  assert.match(root.html, /Drooling/, "back after Undo");
});

test("owner client: the only write is exclude_observation and its undo, validated", async () => {
  const sent = [];
  const auth = { ownerId: () => "owner", epoch: () => 1, getAccessToken: async () => "synthetic", onChange() {} };
  const client = createOwnerClient({ auth, url: "https://relay.invalid", anonKey: "anon",
    fetch: async (url, init) => { sent.push([url.split("/rpc/")[1], JSON.parse(init.body)]); return { ok: true, json: async () => ({ decision_id: 7 }) }; } });
  await client.excludePlay(42);
  await client.restorePlay(7);
  assert.deepEqual(sent, [["lde_decide", { p_kind: "exclude_observation", p_observation_id: 42 }], ["lde_decision_revoke", { p_decision: 7 }]]);
  await assert.rejects(client.excludePlay("42"), /bad_play/);
  await assert.rejects(client.restorePlay(0), /bad_decision/);
  await assert.rejects(client.call("lde_decide", {}), /rpc_not_allowed/, "generic call() stays read-only");
  const src = readFileSync(new URL("../js/lde/owner-client.js", import.meta.url), "utf8");
  assert.equal((src.match(/rpc\("lde_decide"/g) || []).length, 1);
  assert.match(src, /rpc\("lde_decide", \{ p_kind: "exclude_observation", p_observation_id: observationId \}, epoch\)/);
});
