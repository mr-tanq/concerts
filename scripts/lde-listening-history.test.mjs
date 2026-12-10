// LDE.6c Self "Listening history": formatting, the raw/canonical wording,
// day grouping with whole-day totals, pagination, filters, session
// isolation, escaping and artwork rules. Synthetic data only; a minimal
// fake root stands in for the DOM.

import test from "node:test";
import assert from "node:assert/strict";
import { mountListeningHistory, describe, groupByDay, clock, spoken, dayTitle, SOURCE_LABEL } from "../js/listening-data/listening-history.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function item(i, over = {}) {
  const t = new Date(Date.parse("2026-12-09T20:00:00Z") - i * 600_000).toISOString();
  return {
    id: 1000 - i, t, t_end: null, day: t.slice(0, 10), ms_played: 190_000, duration_ms: 200_000,
    artist: `Synthetic Artist ${i % 3}`, track: `Synthetic Track ${i}`, album: "Synthetic Album", content: "music",
    source: "companion", app: "spotify_android", skipped: null, private_session: null, offline: null,
    provisional: "qualified", canonical: { state: "pending" }, ...over,
  };
}

function fakeAuth(signedIn = true) {
  const listeners = new Set();
  return {
    signedIn,
    isSignedIn() { return this.signedIn; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    fire() { for (const fn of listeners) fn(); },
  };
}

function fakeRoot() {
  const handlers = {};
  return {
    html: "", innerHTML: "", isConnected: true,
    appendChild(n) { this.html = n.html; },
    addEventListener(type, fn) { handlers[type] = fn; },
    contains: () => true,
    querySelectorAll: () => [],
    click(dataset) { handlers.click({ target: { closest: () => ({ dataset }) } }); },
    change(range, value) { handlers.change({ target: { dataset: { range }, value } }); },
    get text() { return this.innerHTML || this.html; },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function setup({ pages, signedIn = true, artworkFor } = {}) {
  const calls = [];
  const queue = [...(pages || [])];
  const client = {
    async history(q) {
      calls.push(q);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next || { items: [], days: [], next_cursor: null, meta: { sources: [], unreconciled_plays: 0, latest_sync_at: null } };
    },
  };
  const auth = fakeAuth(signedIn);
  const root = fakeRoot();
  const view = mountListeningHistory(root, { el: (html) => ({ html }), esc, client, auth, artworkFor, timezone: "Europe/Amsterdam",
    now: () => Date.parse("2026-12-09T21:00:00Z"), doc: null });
  return { calls, auth, root, view, client, queue };
}

test("clock, spoken and day titles", () => {
  assert.equal(clock(190_000), "3:10");
  assert.equal(clock(3_723_000), "1:02:03");
  assert.equal(clock(null), null);
  assert.equal(spoken(0), "0 min");
  assert.equal(spoken(20_000), "under a minute");
  assert.equal(spoken(48 * 60_000), "48 min");
  assert.equal(spoken(134 * 60_000), "2 h 14 min");
  const now = Date.parse("2026-12-09T23:30:00Z"); // already 10 December in Amsterdam
  assert.equal(dayTitle("2026-12-10", "Europe/Amsterdam", now), "Today");
  assert.equal(dayTitle("2026-12-09", "Europe/Amsterdam", now), "Yesterday");
  assert.match(dayTitle("2026-12-01", "Europe/Amsterdam", now), /2026/);
});

test("raw versus canonical: pending plays say 'likely', canonical listens use the build's word", () => {
  assert.deepEqual(describe(item(0)), { text: "Likely qualified", tone: "counted", canonical: "Not yet reconciled" });
  assert.deepEqual(describe(item(0, { provisional: "not_qualified" })), { text: "Likely short play", tone: "short", canonical: "Not yet reconciled" });
  assert.deepEqual(describe(item(0, { canonical: { state: "listen", qualification: "qualified", flags: 0 } })),
    { text: "Qualified", tone: "counted", canonical: "Canonical listen" });
  // The build's qualification wins over the live rule.
  assert.equal(describe(item(0, { provisional: "qualified", canonical: { state: "listen", qualification: "not_qualified", flags: 0 } })).text, "Short play");
  assert.equal(describe(item(0, { canonical: { state: "listen", qualification: "qualified", flags: 1 } })).canonical, "Canonical · possible duplicate");
  assert.equal(describe(item(0, { canonical: { state: "listen", qualification: "qualified", flags: 3 } })).canonical, "Canonical · confirmed duplicate");
  assert.equal(describe(item(0, { canonical: { state: "excluded" } })).text, "Excluded by you");
  assert.equal(describe(item(0, { content: "podcast", canonical: { state: "not_counted" } })).canonical, "Reconciled · podcast, not counted");
});

test("skipped plays stay distinguishable from qualified plays", () => {
  assert.equal(describe(item(0, { skipped: true, provisional: "not_qualified" })).text, "Skipped");
  assert.equal(describe(item(0, { skipped: true, provisional: "not_qualified" })).tone, "short");
  assert.equal(describe(item(0, { skipped: true, provisional: "qualified" })).text, "Likely qualified · skipped late");
  assert.equal(describe(item(0, { source: "lastfm_export", ms_played: null, provisional: "source_asserted" })).tone, "asserted");
  assert.equal(describe(item(0, { provisional: "indeterminate" })).text, "Undetermined length");
});

test("grouping by local day keeps order and attaches whole-day totals", () => {
  const items = [item(0, { day: "2026-12-09" }), item(1, { day: "2026-12-09" }), item(2, { day: "2026-12-08" })];
  const g = groupByDay(items, [{ day: "2026-12-09", plays: 14 }, { day: "2026-12-08", plays: 3 }]);
  assert.deepEqual(g.map((x) => [x.day, x.items.length, x.total.plays]), [["2026-12-09", 2, 14], ["2026-12-08", 1, 3]]);
});

test("first page: request shape, day totals, sync time, unreconciled count, load more", async () => {
  const meta = { sources: ["companion", "lastfm_export"], unreconciled_plays: 2, latest_sync_at: "2026-12-09T20:10:00Z" };
  const { calls, root } = setup({ pages: [
    { items: [item(0), item(1)], days: [{ day: "2026-12-09", plays: 9, ms_played: 1_200_000, qualified: 7, skipped_or_short: 2 }], next_cursor: "1:2", meta },
    { items: [item(2), item(3, { day: "2026-12-08" })], days: [{ day: "2026-12-08", plays: 1, ms_played: 190_000, qualified: 1, skipped_or_short: 0 }], next_cursor: null, meta },
  ] });
  await settle();
  assert.deepEqual(calls[0], { cursor: null, limit: 50, from: null, to: null, sources: null, timezone: "Europe/Amsterdam" });
  assert.match(root.text, /Listening history/);
  assert.match(root.text, /Last Companion sync/);
  assert.match(root.text, /2 plays not yet reconciled/);
  assert.match(root.text, /9 plays · 20 min · 7 qualified · 2 skipped or short/);
  assert.match(root.text, /Likely qualified/);
  assert.match(root.text, /Companion · Spotify/);
  assert.match(root.text, /3:10 of 3:20/);
  assert.match(root.text, /data-act="more"/);
  assert.match(root.text, /data-source="lastfm_export"/);
  root.click({ act: "more" });
  await settle();
  assert.equal(calls[1].cursor, "1:2");
  assert.match(root.text, /Synthetic Track 3/);
  assert.match(root.text, /Synthetic Track 0/, "earlier rows are kept");
  assert.match(root.text, /The beginning of your history/);
  assert.doesNotMatch(root.text, /data-act="more"/);
});

test("filters: a source chip and a date range restart from the newest play", async () => {
  const { calls, root } = setup();
  await settle();
  root.click({ source: "companion" });
  await settle();
  assert.deepEqual(calls.at(-1).sources, ["companion"]);
  assert.equal(calls.at(-1).cursor, null);
  root.change("from", "2026-12-01");
  await settle();
  root.change("to", "2026-12-05");
  await settle();
  assert.deepEqual([calls.at(-1).from, calls.at(-1).to], ["2026-12-01", "2026-12-05"]);
  // An inverted range is refused locally, without a request.
  const n = calls.length;
  root.change("from", "2026-12-09");
  await settle();
  assert.equal(calls.length, n);
  assert.match(root.text, /start date on or before the end date/);
  root.click({ source: "" });
  await settle();
  assert.equal(calls.at(-1).sources, null);
  root.click({ act: "clear" });
  await settle();
  assert.deepEqual([calls.at(-1).from, calls.at(-1).to], [null, null]);
  assert.match(root.text, /No plays in the vault yet|No plays match/);
});

test("session isolation: sign-out clears every row; a late answer from the old session is dropped", async () => {
  let release;
  const slow = new Promise((r) => { release = r; });
  const calls = [];
  const auth = fakeAuth(true);
  const root = fakeRoot();
  const client = { history: (q) => { calls.push(q); return calls.length === 1 ? slow : Promise.resolve({ items: [], days: [], next_cursor: null, meta: {} }); } };
  mountListeningHistory(root, { el: (html) => ({ html }), esc, client, auth, timezone: "UTC", doc: null });
  auth.signedIn = false; auth.fire();
  release({ items: [item(0, { track: "Old Session Track" })], days: [], next_cursor: null, meta: {} });
  await settle();
  assert.doesNotMatch(root.text, /Old Session Track/);
  assert.match(root.text, /Sign in to the vault/);
  // Signing in again reads afresh.
  auth.signedIn = true; auth.fire();
  await settle();
  assert.equal(calls.length, 2);
  assert.doesNotMatch(root.text, /Old Session Track/);
});

test("signed out: no request at all", async () => {
  const { calls, root } = setup({ signedIn: false });
  await settle();
  assert.equal(calls.length, 0);
  assert.match(root.text, /Sign in to the vault in Settings/);
});

test("errors carry no response content; a superseded session shows nothing", async () => {
  const err = (code) => Object.assign(new Error(code), { code });
  const { root } = setup({ pages: [err("superseded")] });
  await settle();
  assert.match(root.text, /session changed/);
  const t2 = setup({ pages: [err("http_500")] });
  await settle();
  assert.match(t2.root.text, /could not be read/);
  // An unknown device time zone falls back to UTC once.
  const t3 = setup({ pages: [err("bad_timezone")] });
  await settle();
  assert.equal(t3.calls[1].timezone, "UTC");
});

test("everything from the vault is escaped", async () => {
  const evil = item(0, { track: `<img src=x onerror=alert(1)>`, artist: `"><script>x</script>`, album: "A & B" });
  const { root } = setup({ pages: [{ items: [evil], days: [], next_cursor: null, meta: {} }] });
  await settle();
  assert.doesNotMatch(root.text, /<img src=x|<script>/);
  assert.match(root.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(root.text, /A &amp; B/);
});

test("artwork: only https URLs from artworkFor, lazy, no referrer; otherwise a monogram", async () => {
  const asked = [];
  const artworkFor = (q) => { asked.push(q); return q.artist === "Synthetic Artist 0" ? "https://img.example.invalid/a.jpg" : q.artist === "Synthetic Artist 1" ? "http://insecure.invalid/b.jpg" : null; };
  const { root } = setup({ artworkFor, pages: [{ items: [item(0), item(1), item(2)], days: [], next_cursor: null, meta: {} }] });
  await settle();
  assert.deepEqual(asked[0], { artist: "Synthetic Artist 0", album: "Synthetic Album" });
  assert.equal((root.text.match(/<img /g) || []).length, 1);
  assert.match(root.text, /src="https:\/\/img\.example\.invalid\/a\.jpg" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"/);
  assert.doesNotMatch(root.text, /insecure\.invalid/);
  assert.equal((root.text.match(/history-mono/g) || []).length, 3);
});

test("source labels cover every vault source", () => {
  assert.deepEqual(Object.keys(SOURCE_LABEL).sort(), ["companion", "lastfm_export", "manual", "spotify_extended"]);
});
