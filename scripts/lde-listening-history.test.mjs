// Synthetic tests for the Recently Played view and its privacy boundaries.

import test from "node:test";
import assert from "node:assert/strict";
import { mountListeningHistory, groupByDay, dayTitle, isLocalImage, SOURCE_LABEL, isMusicPlay } from "../js/listening-data/listening-history.js";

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
    apply({ source = "", from = "", to = "" }) {
      let error;
      handlers.submit({ preventDefault() {}, target: { matches: () => true, elements: {
        source: { value: source }, from: { value: from },
        to: { value: to, setCustomValidity(value) { error = value; }, reportValidity() {} },
      } } });
      return error;
    },
    imageError(image) { handlers.error({ target: image }); },
    get text() { return this.innerHTML || this.html; },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

const ORIGIN = "https://site.example.invalid";
const BASE = `${ORIGIN}/concerts/`;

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
    now: () => Date.parse("2026-12-09T21:00:00Z"), doc: null, base: BASE });
  return { calls, auth, root, view, client, queue };
}

test("day labels follow the local calendar across midnight and daylight saving", () => {
  const now = Date.parse("2026-12-09T23:30:00Z");
  assert.equal(dayTitle("2026-12-10", "Europe/Amsterdam", now), "Today");
  assert.equal(dayTitle("2026-12-09", "Europe/Amsterdam", now), "Yesterday");
  assert.match(dayTitle("2026-12-01", "Europe/Amsterdam", now), /2026/);
  assert.equal(dayTitle("2026-03-29", "Europe/Amsterdam", Date.parse("2026-03-29T22:30:00Z")), "Yesterday");
});

test("grouping keeps play order and joins adjacent pages on the same day", () => {
  const items = [item(0), item(1), item(2, { day: "2026-12-08" })];
  assert.deepEqual(groupByDay(items).map((group) => [group.day, group.items.map((it) => it.id)]), [
    ["2026-12-09", [1000, 999]], ["2026-12-08", [998]],
  ]);
});

test("compact default shows recent tracks, then full history paginates without duplicating the preview", async () => {
  const recent = Array.from({ length: 8 }, (_, i) => item(i, i === 1 ? { day: "2026-12-08" } : {}));
  const first = Array.from({ length: 50 }, (_, i) => item(i));
  const { calls, root } = setup({ pages: [
    { items: recent, next_cursor: "recent" },
    { items: first, next_cursor: "full" },
    { items: [item(50)], next_cursor: null },
    { items: [item(0)] },
  ] });
  await settle();
  assert.deepEqual(calls[0], { cursor: null, limit: 8, from: null, to: null, sources: null, timezone: "Europe/Amsterdam" });
  assert.match(root.text, /Recently played/);
  assert.match(root.text, /Today/);
  assert.match(root.text, /Yesterday/);
  assert.match(root.text, /Synthetic Artist 1/);
  assert.match(root.text, /<time class="history-time"/);
  assert.match(root.text, /View full history/);
  assert.doesNotMatch(root.text, /<input|<select|canonical|provisional|qualified|skipped|reconcil|excluded|Synthetic Album/i);
  root.click({ act: "full" });
  await settle();
  assert.equal(calls[1].limit, 50);
  assert.equal(calls[1].cursor, null);
  assert.match(root.text, /Listening history/);
  assert.match(root.text, /<details class="history-filters">/);
  assert.doesNotMatch(root.text, /<details[^>]* open/);
  root.click({ act: "more" });
  await settle();
  assert.equal(calls[2].cursor, "full");
  assert.match(root.text, /Synthetic Track 50/);
  assert.equal((root.text.match(/Synthetic Track 0/g) || []).length, 1);
  assert.doesNotMatch(root.text, /data-act="more"/);
  root.click({ act: "recent" });
  await settle();
  assert.equal(calls[3].limit, 8);
  assert.doesNotMatch(root.text, /Synthetic Track 50|<details/);
});

test("music view uses canonical qualification and only live provisional qualification for pending records", () => {
  const play = (over) => item(0, over);
  for (const over of [
    { content: "video" }, { content: "podcast" }, { skipped: true },
    { provisional: "not_qualified" }, { provisional: "indeterminate" },
    { canonical: { state: "excluded" } }, { canonical: { state: "evidence" } },
    { canonical: { state: "not_counted" } }, { canonical: { state: "listen", qualification: "not_qualified" } },
    { canonical: null },
  ]) assert.equal(isMusicPlay(play(over)), false, JSON.stringify(over));
  assert.equal(isMusicPlay(play({ canonical: { state: "listen", qualification: "qualified" }, provisional: "not_qualified" })), true);
  assert.equal(isMusicPlay(play({ source: "lastfm_export", ms_played: null, provisional: "source_asserted" })), true);
  assert.equal(isMusicPlay(play({})), true);
});

test("filtered raw pages refill the preview without hiding genuine repeated plays", async () => {
  const repeated = { track: "Repeated Song", artist: "Synthetic Artist" };
  const page = [
    item(0, { content: "video", track: "Non Music Video" }),
    item(1, { provisional: "not_qualified", track: "Short Fragment" }),
    item(2, { canonical: { state: "evidence" }, track: "Corroboration" }),
    item(3, repeated), item(4, repeated), item(5), item(6), item(7),
  ];
  const { root, calls, view } = setup({ pages: [
    { items: page, next_cursor: "raw-next" },
    { items: [item(8), item(9), item(10)], next_cursor: "older" },
  ] });
  await settle();
  assert.equal(view.loaded, 8);
  assert.equal(calls[1].cursor, "raw-next");
  assert.equal(calls[1].limit, 3);
  assert.doesNotMatch(root.text, /Non Music Video|Short Fragment|Corroboration/);
  assert.equal((root.text.match(/Repeated Song/g) || []).length, 2);
});

test("bounded scanning retains a continuation when no qualifying rows occur", async () => {
  const pages = Array.from({ length: 12 }, (_, i) => ({
    items: Array.from({ length: 8 }, (_, j) => item(i * 8 + j, { content: "video" })),
    next_cursor: "page-" + i,
  }));
  const { root, calls, view } = setup({ pages });
  await settle();
  assert.equal(calls.length, 12);
  assert.equal(view.loaded, 0);
  assert.match(root.text, /View full history/);
  assert.doesNotMatch(root.text, /No plays yet/);
});

test("filters apply only in the full view and clear together", async () => {
  const { calls, root } = setup({ pages: [{ items: [item(0)] }] });
  await settle();
  root.click({ act: "full" });
  await settle();
  root.apply({ source: "companion", from: "2026-12-01", to: "2026-12-05" });
  await settle();
  assert.deepEqual(calls[2], { cursor: null, limit: 50, from: "2026-12-01", to: "2026-12-05", sources: ["companion"], timezone: "Europe/Amsterdam" });
  assert.match(root.text, /No plays match these filters/);
  assert.match(root.apply({ from: "2026-12-09", to: "2026-12-05" }), /start date on or before the end date/);
  assert.equal(calls.length, 3);
  root.click({ act: "clear" });
  await settle();
  assert.deepEqual([calls[3].from, calls[3].to, calls[3].sources], [null, null, null]);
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
  assert.match(root.text, /&quot;&gt;&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(root.text, /A &amp; B/);
});

test("artwork prefers a bundled cover, uses a bundled artist fallback and rejects CDN images", async () => {
  const asked = [];
  const covers = [
    { album: "assets/albums/local.jpg", artist: "assets/artists/local.jpg" },
    { album: "https://cdn-images.dzcdn.net/a.jpg", artist: "assets/artists/local.jpg" },
    { album: "https://lastfm-img.freetls.fastly.net/a.jpg", artist: "https://cdn.example.invalid/artist.jpg" },
  ];
  const artworkFor = (query) => { asked.push(query); return covers[asked.length - 1]; };
  const { root } = setup({ artworkFor, pages: [{ items: [item(0), item(1), item(2)] }] });
  await settle();
  assert.deepEqual(asked[0], { artist: "Synthetic Artist 0", album: "Synthetic Album" });
  const imgs = root.text.match(/<img [^>]*>/g) || [];
  assert.equal(imgs.length, 2);
  assert.match(imgs[0], /src="https:\/\/site\.example\.invalid\/concerts\/assets\/albums\/local\.jpg"/);
  assert.match(imgs[0], /data-fallback="[^"]+\/assets\/artists\/local\.jpg"/);
  assert.match(imgs[1], /src="[^"]+\/assets\/artists\/local\.jpg"/);
  assert.doesNotMatch(root.text, /dzcdn|fastly|cdn\.example/);
  assert.equal((root.text.match(/history-mono/g) || []).length, 3);
  let removed = false;
  const image = { matches: () => true, dataset: { fallback: `${BASE}assets/artists/local.jpg` }, remove() { removed = true; } };
  root.imageError(image);
  assert.equal(image.src, `${BASE}assets/artists/local.jpg`);
  root.imageError(image);
  assert.equal(removed, true, "monogram remains when both images fail");
});

test("only bundled same-origin raster asset paths are accepted", () => {
  for (const ok of ["assets/a.jpg", "./assets/artist/a.webp", "/concerts/assets/a.png", `${BASE}assets/a.avif`]) assert.equal(isLocalImage(ok, BASE), true, ok);
  for (const bad of ["https://cdn-images.dzcdn.net/a.jpg", "http://site.example.invalid/concerts/assets/a.jpg", "//site.example.invalid/concerts/assets/a.jpg",
    "data:image/png;base64,AA", "blob:https://site.example.invalid/1", "javascript:alert(1)", "", null, 42,
    "/assets/a.jpg", "assets/../redirect.jpg", "assets/%2e%2e/a.jpg", "assets/a.jpg?private=1", "assets/a.svg", "assets/a.jpg#private"]) {
    assert.equal(isLocalImage(bad, BASE), false, String(bad));
  }
  assert.equal(isLocalImage("assets/a.jpg", null), false);
});

test("source labels cover every vault source", () => {
  assert.deepEqual(Object.keys(SOURCE_LABEL).sort(), ["companion", "lastfm_export", "manual", "spotify_extended"]);
});
