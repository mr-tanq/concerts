// Listening Mirror 2.0, The New Listening Mirror (Ink & Strata preview):
// the shell (TODAY · LIVE · STORY, start screen), the mini-player's battery
// rules, Today's blocks and the Deciding reasons. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { miniLabel, createMiniPlayer, MINI } from "../js/ink/mini-player.js";
import { calendarDistance, calendarOffset, dayPick, todayModel, TODAY } from "../js/ink/today.js";
import { decisionReasons, reasonsHTML } from "../js/ink/reasons.js";

function memStorage() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; }
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// shell.js reaches the listening providers, which expect a browser; give it
// just enough of one to import, then test its pure parts.
globalThis.localStorage ??= memStorage();
globalThis.sessionStorage ??= memStorage();
const shell = await import("../js/ink/shell.js");

// ---------------------------------------------------------------- shell
test("shell: five sections, the Mirror in the middle, and every classic tab has one", () => {
  assert.deepEqual(shell.SECTIONS.map(([s]) => s), ["today", "live", "mirror", "self", "story"]);
  assert.equal(shell.sectionOf("today"), "today");
  assert.equal(shell.sectionOf("concerts"), "live");
  assert.equal(shell.sectionOf("mirror"), "mirror");
  assert.equal(shell.sectionOf("identity"), "self");
  for (const tab of ["archive", "story", "places", "realm"]) assert.equal(shell.sectionOf(tab), "story");
  assert.deepEqual(shell.SELF_SEGMENTS.map(([s]) => s), ["overview", "artists", "history", "discover"]);
  assert.deepEqual(shell.STORY_SEGMENTS.map(([s, , tab]) => [s, tab]), [["archive", "archive"], ["time", "story"], ["places", "places"]]);
});

test("shell: Self and Story remember their view; Story opens on the Archive", () => {
  const s = memStorage();
  assert.deepEqual(shell.readSegments(s), { self: "overview", story: "archive" });
  shell.writeSegment("self", "history", s);
  shell.writeSegment("story", "places", s);
  assert.deepEqual(shell.readSegments(s), { self: "history", story: "places" });
  shell.writeSegment("self", "nonsense", s);
  shell.writeSegment("story", "realm", s);
  assert.deepEqual(shell.readSegments(s), { self: "history", story: "places" }, "unknown views are ignored");
  assert.equal(shell.storyTab("time"), "story");
  assert.equal(shell.storyTab("unknown"), "archive");
});

test("shell: the earlier Story lens is carried over once", () => {
  for (const [lens, story] of [["story", "time"], ["archive", "archive"], ["realm", "places"], ["identity", "archive"]]) {
    const s = memStorage();
    s.setItem("lm_ink_lens", lens);
    assert.equal(shell.readSegments(s).story, story, lens);
    assert.equal(s.getItem("lm_ink_lens"), null, "the old key is gone");
    assert.equal(JSON.parse(s.getItem(shell.SEG_KEY)).story, story);
  }
});

test("shell: the app opens on Today, or straight into Deciding when chosen", () => {
  const s = memStorage();
  assert.equal(shell.readStartOn(s), "today");
  assert.equal(shell.firstShellTab(shell.readStartOn(s)), "today");
  shell.writeStartOn("deciding", s);
  assert.equal(shell.readStartOn(s), "deciding");
  assert.equal(shell.firstShellTab(shell.readStartOn(s)), "concerts");
  shell.writeStartOn("anything else", s);
  assert.equal(shell.readStartOn(s), "today");
});

test("shell: the seek waveform is fixed per track and differs between tracks", () => {
  const a = shell.waveformFor("Song\u0000Band"), b = shell.waveformFor("Song\u0000Band"), c = shell.waveformFor("Other\u0000Band");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^url\("data:image\/svg\+xml,/);
  assert.equal((decodeURIComponent(a).match(/<rect /g) || []).length, 72);
});

test("shell: the classic layout never loads the shell", () => {
  const app = fs.readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /^import[^;]*\.\/ink\/shell\.js/m, "shell.js is a dynamic import only");
  assert.match(app, /if \(inkShellOn\) \{[\s\S]*?import\("\.\/ink\/shell\.js/, "loaded only with the preview on");
  assert.match(app, /else if \(!inkShell\) stopMirrorPolling\(\)/, "classic tab changes still stop the Mirror's polling");
});

// ---------------------------------------------------------------- mini-player
test("mini-player: labels say only what the state says", () => {
  assert.deepEqual(miniLabel(null), { idle: true, title: "Mirror", detail: "Nothing playing right now", artwork: null, playing: false });
  const l = miniLabel({ track: "T", artist: "A, B", primaryArtist: "A", artwork: "https://i.example/a.jpg", isPlaying: false });
  assert.equal(l.title, "T"); assert.equal(l.detail, "A, B"); assert.equal(l.playing, false);
  assert.equal(l.artwork, "https://i.example/a.jpg");
  assert.equal(miniLabel({ track: "T", artwork: "javascript:alert(1)" }).artwork, null);
  assert.equal(miniLabel({ track: "T", artwork: "http://plain.example/a.jpg" }).artwork, null);
});

function fakeClock() {
  let now = 0, id = 0; const timers = new Map();
  return {
    setTimer: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (i) => { timers.delete(i); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}
function fakeDoc() {
  const l = new Map();
  return { hidden: false, addEventListener: (t, f) => l.set(t, f), removeEventListener: (t) => l.delete(t), fire: (t) => l.get(t)?.() };
}

test("mini-player: one short reading every 30 s, never a running poll", () => {
  const clock = fakeClock(), doc = fakeDoc(), labels = [];
  let starts = 0, stops = 0, live = null;
  const p = createMiniPlayer({
    sources: () => ({ spotify: true, android: false }),
    start: (o) => { starts++; live = o; },
    stop: () => { stops++; live = null; },
    onLabel: (l) => labels.push(l),
    doc, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  p.start();
  assert.equal(starts, 1);
  live.onState({ track: "Song", artist: "Band", isPlaying: true });
  clock.advance(MINI.settleMs);
  assert.equal(labels.at(-1).title, "Song");
  assert.equal(stops, 1, "the provider is stopped as soon as the reading settles");
  clock.advance(MINI.everyMs - 1);
  assert.equal(starts, 1);
  clock.advance(1);
  assert.equal(starts, 2, "the next reading comes 30 s later");
  clock.advance(MINI.burstMs);
  assert.equal(stops, 2, "a reading that never answers is ended by the burst limit");
  p.stop();
  clock.advance(MINI.everyMs * 3);
  assert.equal(starts, 2, "stopped means stopped");
  assert.equal(clock.pending(), 0);
});

test("mini-player: a hidden page reads nothing; no source reads nothing", () => {
  const clock = fakeClock(), doc = fakeDoc(), labels = [];
  let starts = 0;
  const p = createMiniPlayer({ sources: () => ({ spotify: false, android: false }), start: () => { starts++; }, stop: () => {}, onLabel: (l) => labels.push(l), doc, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  p.start();
  assert.equal(starts, 0);
  assert.equal(labels.at(-1).idle, true);
  p.stop();
  const doc2 = fakeDoc(); doc2.hidden = true;
  let starts2 = 0;
  const q = createMiniPlayer({ sources: () => ({ spotify: true, android: false }), start: () => { starts2++; }, stop: () => {}, onLabel: () => {}, doc: doc2, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  q.start();
  clock.advance(MINI.everyMs * 4);
  assert.equal(starts2, 0, "nothing while hidden");
  doc2.hidden = false; doc2.fire("visibilitychange");
  assert.equal(starts2, 1, "reads again on return");
  q.stop();
});

// ---------------------------------------------------------------- Today
test("today: calendar distance ignores the year, wraps at New Year, handles 29 February", () => {
  assert.equal(calendarDistance("2019-12-14", "2026-12-14"), 0);
  assert.equal(calendarDistance("2019-12-31", "2027-01-01"), 1);
  assert.equal(calendarDistance("2020-02-29", "2027-02-28"), 0);
  assert.equal(calendarDistance("2018-06-14", "2026-12-14"), 182, "the nearer side: forward to next June");
});

test("today: the day's pick is stable for a day", () => {
  const list = ["a", "b", "c", "d", "e"];
  assert.equal(dayPick(list, "2026-12-14"), dayPick(list, "2026-12-14"));
  assert.equal(dayPick([], "2026-12-14"), null);
  const seen = new Set(Array.from({ length: 30 }, (_, i) => dayPick(list, `2026-11-${String(i + 1).padStart(2, "0")}`)));
  assert.ok(seen.size > 1, "it changes across days");
});

const night = (id, date, artist, extra = {}) => ({ id, date, artist, venue: "Hall", city: "Town", ...extra });

test("today: tonight, this week and the morning after come from the planned nights", () => {
  const planned = [
    night("p1", "2026-12-14", "Tonight Band"),
    night("p2", "2026-12-17", "Thursday Band"),
    night("p3", "2026-12-25", "Later Band"),
    night("p4", "2026-12-12", "Saturday Band"),
    night("p5", "2026-11-30", "Old Band"),
    night("f1", "2026-12-13", "Fest", { isFestival: true, endDate: "2026-12-15" }),
  ];
  const m = todayModel({ today: "2026-12-14", planned });
  assert.deepEqual(m.tonight.map((c) => c.id), ["f1", "p1"], "a festival running today is tonight too");
  assert.deepEqual(m.week.map((c) => c.id), ["p2"]);
  assert.equal(m.next, null, "no 'coming up' when there is something this week");
  assert.deepEqual(m.morning.map((c) => c.id), ["p4"], "within a week, never older");
});

test("today: with nothing this week, only the next night; with nothing planned, nothing", () => {
  const m = todayModel({ today: "2026-12-14", planned: [night("p3", "2027-01-25", "Later"), night("p9", "2027-03-01", "Much later")] });
  assert.deepEqual([m.tonight.length, m.week.length], [0, 0]);
  assert.equal(m.next.id, "p3");
  const empty = todayModel({ today: "2026-12-14" });
  assert.deepEqual([empty.tonight, empty.week, empty.next, empty.morning, empty.fromArchive, empty.echo], [[], [], null, [], null, null], "no filler");
});

test("today: an anniversary shows on its day and the days before, never after it passed", () => {
  const archive = [night("pl", "2002-12-21", "Paradise Lost"), night("x", "2015-03-03", "Other")];
  for (const [today, label] of [["2026-12-18", "24 years ago this week"], ["2026-12-21", "24 years ago today"]]) {
    const m = todayModel({ today, archive });
    assert.deepEqual([m.fromArchive.kind, m.fromArchive.c.id, m.fromArchive.label], ["anniversary", "pl", label], today);
  }
  for (const today of ["2026-12-22", "2026-12-23", "2026-12-24"]) {
    assert.equal(todayModel({ today, archive }).fromArchive.kind, "pick", `${today}: the night of the 21st has passed`);
  }
  assert.equal(todayModel({ today: "2026-12-17", archive }).fromArchive.kind, "pick", "more than three days ahead");
  // Across New Year the years count to the anniversary's own year.
  const ny = todayModel({ today: "2026-12-30", archive: [night("ny", "2002-01-01", "New Year Band")] });
  assert.deepEqual([ny.fromArchive.kind, ny.fromArchive.label], ["anniversary", "25 years ago this week"]);
  assert.deepEqual(calendarOffset("2002-12-21", "2026-12-23"), { offset: -2, year: 2026 });
  assert.deepEqual(calendarOffset("2020-02-29", "2027-02-27"), { offset: 1, year: 2027 });
});

test("today: an anniversary within three days wins over the daily pick", () => {
  const archive = [night("a1", "2019-12-15", "Anniv Band"), night("a2", "2021-06-01", "Other"), night("a3", "2026-12-15", "Future")];
  const m = todayModel({ today: "2026-12-14", archive });
  assert.equal(m.fromArchive.kind, "anniversary");
  assert.equal(m.fromArchive.c.id, "a1");
  assert.equal(m.fromArchive.label, "7 years ago this week");
  const same = todayModel({ today: "2026-12-15", archive: [night("a1", "2019-12-15", "Anniv Band")] });
  assert.equal(same.fromArchive.label, "7 years ago today");
  const pick = todayModel({ today: "2026-12-14", archive: [night("a2", "2021-06-01", "Other")] });
  assert.deepEqual([pick.fromArchive.kind, pick.fromArchive.label], ["pick", "From the archive"]);
  const sameYear = todayModel({ today: "2026-12-14", archive: [night("a4", "2026-12-12", "Last weekend")] });
  assert.equal(sameYear.fromArchive.kind, "pick", "this year's night is not an anniversary");
});

test("today: no Echo without listening", () => {
  const m = todayModel({ today: "2026-12-14", archive: [night("a1", "2026-11-01", "Band")], seenOf: (c) => [c.artist], timeseries: null });
  assert.equal(m.echo, null);
  assert.equal(TODAY.echoMinDays, 14);
});

// ---------------------------------------------------------------- Deciding reasons
test("reasons: the recommender's reason first, then the Archive, never the score", () => {
  const archive = [night("a1", "2019-05-01", "Bonobo"), night("a2", "2023-03-02", "Other", { seenArtists: ["Other", "Bonobo"] }), night("a3", "2027-01-01", "Bonobo")];
  const seenOf = (c) => c.seenArtists || [c.artist];
  const c = { artist: "Bonobo", match: { score: 48 } };
  const lines = decisionReasons(c, { primary: "You play Bonobo", archive, seenOf, today: "2026-12-14" });
  assert.deepEqual(lines, ["You play Bonobo", "You've seen Bonobo twice, last in 2023"]);
  assert.ok(!lines.join(" ").includes("48"));
  assert.deepEqual(decisionReasons({ artist: "Nova" }, { primary: "Because you play Bonobo", archive, seenOf, today: "2026-12-14" }),
    ["Because you play Bonobo", "First time live — not in your Archive yet"]);
  assert.deepEqual(decisionReasons({ artist: "Nova" }, { primary: "You play Nova", archive: [] }), ["You play Nova"], "no Archive, no claim");
  assert.deepEqual(decisionReasons({ artist: "Fest", isFestival: true }, { primary: "X plays here", archive, seenOf }), ["X plays here"]);
  assert.equal(decisionReasons({ artist: "Beyoncé" }, { archive: [night("b", "2020-01-01", "Beyonce")], seenOf, today: "2026-01-01" })[0], "You've seen Beyoncé once, last in 2020");
});

test("reasons: rendered escaped, nothing when there is nothing to say", () => {
  assert.equal(reasonsHTML([], esc), "");
  assert.equal(reasonsHTML(["<b>x</b>"], esc), '<ul class="ink-reasons" aria-label="Why this night"><li>&lt;b&gt;x&lt;/b&gt;</li></ul>');
});

// ---------------------------------------------------------------- design
test("design: the shell keeps to Ink & Strata and stays still", () => {
  const css = fs.readFileSync(new URL("../css/ink-shell.css", import.meta.url), "utf8");
  assert.match(css, /--ember: #7cc2d2/, "the classic accent becomes ice blue");
  assert.doesNotMatch(css, /animation:\s*(?!none)[a-z]/i, "no continuous animation in the shell");
  assert.match(css, /\.mirror-art::before \{ animation: none/, "the cover's breathing loop is off");
  assert.match(css, /html\.ink-shell #panel-concerts \.stage-score \{ display: none; \}/, "the floating label gives way to the reasons");
  assert.doesNotMatch(css, /filter:\s*(?!none)/, "real covers and photos are never recoloured");
  const style = fs.readFileSync(new URL("../css/style.css", import.meta.url), "utf8");
  assert.match(style, /html\.ink-shell nav\.rail \{ display: none; \}/);
});
