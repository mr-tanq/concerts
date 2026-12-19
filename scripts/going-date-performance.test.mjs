import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const extract = (start, end) => {
  const a = app.indexOf(start), b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return app.slice(a, b);
};
// Run the real production date and Going functions, with a controlled
// clock and synthetic concerts. No app boot, browser, network or user data.
const source = [
  extract("function pastPlannedConcerts(", "function workReminderFor("),
  extract("function interestedUpcoming(", "let goingCalendarMonth"),
  extract("function daysUntil(", "// Ten-day work cycle:")
].join("\n");
function setup(concerts = [], instant = "2026-12-19T12:00:00Z", instrument = true) {
  let now = Date.parse(instant), constructed = 0, formatted = 0;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  function CountingFormatter(...args) {
    constructed++;
    const formatter = new Intl.DateTimeFormat(...args);
    return { formatToParts(date) { formatted++; return formatter.formatToParts(date); } };
  }
  const ctx = vm.createContext({ Date: Clock, Intl: instrument ? { DateTimeFormat: CountingFormatter } : Intl,
    plannedConcerts: concerts });
  vm.runInContext(source, ctx);
  return {
    today: () => vm.runInContext("dutchToday()", ctx),
    lists: () => vm.runInContext("({ tickets: ticketedUpcoming(), interested: interestedUpcoming() })", ctx),
    days: date => { ctx.date = date; return vm.runInContext("daysUntil(date)", ctx); },
    run: repetitions => { ctx.repetitions = repetitions; return vm.runInContext(`
      (() => {
        let checksum = 0;
        for (let i = 0; i < repetitions; i++) {
          const tickets = ticketedUpcoming(), interested = interestedUpcoming();
          checksum += tickets.length + interested.length;
          for (const concert of tickets.slice(0, 20)) checksum += daysUntil(concert.date);
        }
        return checksum;
      })()`, ctx); },
    setTime: instant => { now = Date.parse(instant); },
    counts: () => ({ constructed, formatted })
  };
}
const show = (id, date, ticket, extra = {}) => ({ id, date, practical: { ticketBought: ticket }, ...extra });
const ids = concerts => Array.from(concerts, c => c.id);
const fixture = [
  show("later", "2026-12-21", true),
  show("today", "2026-12-19", false),
  show("past", "2026-12-18", true),
  show("ongoing", "2026-12-18", true, { schedule: { date: "2026-12-18", end: { at: "2026-12-19T12:01:00Z" } } }),
  show("ended", "2026-12-18", true, { schedule: { date: "2026-12-18", end: { at: "2026-12-19T12:00:00Z" } } }),
  show("festival", "2026-12-17", false, { endDate: "2026-12-20" }),
  show("wrong-schedule-date", "2026-12-18", false, { schedule: { date: "2026-12-19", end: { at: "2026-12-19T16:00:00Z" } } }),
  { id: "unticketed", date: "2026-12-20" },
];
test("Going retains ticket and interested membership, sorting, multi-day and overnight rules", () => {
  const h = setup(fixture);
  const a = h.lists();
  assert.deepEqual(ids(a.tickets), ["ongoing", "later"]);
  assert.deepEqual(ids(a.interested), ["festival", "today", "unticketed"]);
  h.setTime("2026-12-19T12:01:00Z");
  assert.deepEqual(ids(h.lists().tickets), ["later"]);
});
test("date formatter is reused without caching today's value across Amsterdam midnight and DST", () => {
  const h = setup([], "2026-12-19T22:59:59Z");
  assert.equal(h.today(), "2026-12-19");
  h.setTime("2026-12-19T23:00:00Z");
  assert.equal(h.today(), "2026-12-20");
  assert.equal(h.days("2026-12-21"), 1);
  // Summer Amsterdam midnight is 22:00 UTC, not the winter 23:00.
  h.setTime("2026-07-01T21:59:59Z");
  assert.equal(h.today(), "2026-07-01");
  h.setTime("2026-07-01T22:00:00Z");
  assert.equal(h.today(), "2026-07-02");
  // The repeated hour across autumn DST changes must not change the date.
  h.setTime("2026-10-25T00:59:59Z");
  assert.equal(h.today(), "2026-10-25");
  h.setTime("2026-10-25T01:00:00Z");
  assert.equal(h.today(), "2026-10-25");
  assert.equal(h.counts().constructed, 1);
  assert.equal(h.counts().formatted, 7);
});
test("each Going scan formats today once, not once per concert", () => {
  const items = Array.from({ length: 300 }, (_, i) => show(String(i), "2027-01-01", i % 2 === 0));
  const h = setup(items);
  assert.equal(h.lists().tickets.length, 150);
  const first = h.counts();
  assert.deepEqual(first, { constructed: 1, formatted: 2 });
  h.lists();
  assert.deepEqual(h.counts(), { constructed: 1, formatted: 4 });
});
test("a fresh scan after local midnight excludes yesterday's ended concerts", () => {
  const h = setup([show("tonight", "2026-12-19", true)], "2026-12-19T22:59:59Z");
  assert.deepEqual(ids(h.lists().tickets), ["tonight"]);
  h.setTime("2026-12-19T23:00:00Z");
  assert.deepEqual(ids(h.lists().tickets), []);
});

// Opt-in CPU benchmark, using the real Intl implementation with exactly
// the same 300 synthetic concerts and 5 repeated list/countdown draws.
// Compare this on base and PR; no machine-specific time threshold in CI.
if (process.env.LM_DATE_BENCH === "1") {
  test("controlled Going/date CPU and formatter benchmark", () => {
    const items = Array.from({ length: 300 }, (_, i) =>
      show(String(i), `2027-01-${String(1 + i % 28).padStart(2, "0")}`, i % 2 === 0));
    const measured = [];
    let checksum;
    for (let i = 0; i < 7; i++) {
      const h = setup(items, "2026-12-19T12:00:00Z", false);
      const start = performance.now();
      const value = h.run(5);
      const elapsed = performance.now() - start;
      if (checksum == null) checksum = value;
      assert.equal(value, checksum);
      measured.push(elapsed);
    }
    const counted = setup(items);
    assert.equal(counted.run(5), checksum);
    console.log("Going benchmark ms (7 runs):", measured.map(x => x.toFixed(2)).join(", "),
      "median:", measured.sort((a,b) => a-b)[3].toFixed(2), "counts:", JSON.stringify(counted.counts()), "checksum:", checksum);
  });
}
