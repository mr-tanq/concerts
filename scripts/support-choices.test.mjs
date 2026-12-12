// "Before the headliner" covers every upcoming Going night with a known
// opening act, not only the next 60 days. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { supportChoices } from "../js/concert-discovery.js";

const night = (id, date, artist, support = [], extra = {}) => ({ id, date, artist, venue: "Hall", city: "Utrecht", supportingArtists: support, ...extra });

test("opening acts of all upcoming nights are shown, soonest first", () => {
  const concerts = [
    night("far", "2027-11-20", "Late Band", ["Far Opener"]),
    night("soon", "2026-12-14", "Next Band", ["Soon Opener"]),
    night("mid", "2027-04-02", "Spring Band", [], { schedule: { date: "2027-04-02", support: [{ name: "Timetable Opener" }] } }),
    night("past", "2026-12-01", "Old Band", ["Past Opener"]),
    night("none", "2027-02-01", "Solo Band"),
    night("tba", "2027-03-01", "Quiet Band", ["TBA", "Support"]),
    night("nosupport", "2027-05-01", "Main Only", ["Listed Opener"], { schedule: { date: "2027-05-01", noSupport: true } }),
  ];
  const names = supportChoices(concerts, "2026-12-13", {}, true).map((c) => c.name);
  assert.deepEqual(names, ["Soon Opener", "Timetable Opener", "Far Opener"]);
});

test("on the same night the least-played act comes first; repeats appear once", () => {
  const concerts = [
    night("a", "2027-01-10", "Head", ["Known Act", "New Act"]),
    night("b", "2027-06-10", "Other Head", ["Known Act"]),
  ];
  const r = supportChoices(concerts, "2026-12-13", { "known act": 40 }, true);
  assert.deepEqual(r.map((c) => [c.name, c.plays]), [["New Act", 0], ["Known Act", 40]]);
});
