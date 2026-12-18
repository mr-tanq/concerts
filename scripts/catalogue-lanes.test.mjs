// Three request lanes for the neutral catalogue (owner decision, 18 Dec 2026).
// Regression scenarios are the real cases that exposed the date-only queue:
// High Parasite + Nailed To Obscurity, dB's Utrecht, 11 April 2027
// (Podiuminfo 507879, position 1,201 of the old queue) and Gogol Bordello,
// TivoliVredenburg Utrecht, 7 August 2027 (507689, position 4,504). Every
// other record is synthetic; no network access.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collectNeutralPodium, selectDue, seedFirstSeen, LANE_SHARE } from "./lib/neutral-concert-catalogue.mjs";
import { buildDailyCatalogue, dayIndexSnapshots } from "./run-neutral-catalogue.mjs";
import { rankVaultCatalogue } from "../js/listening-data/vault-concert-ranking.js";

const HOUR = 3600000, DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-18T12:00:00Z");
const START = "2026-12-18", END = "2028-06-17";
const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];
const iso = t => new Date(t).toISOString().slice(0, 10);
const addDays = (date, n) => iso(Date.parse(date) + n * DAY);
const dutch = date => { const d = new Date(date + "T00:00:00Z"); return d.getUTCDate() + " " + MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear(); };

const HIGH_PARASITE = { id: "507879", date: "2027-04-11", title: "High Parasite + Nailed To Obscurity", venue: "dB's", city: "Utrecht",
  href: "https://www.podiuminfo.nl/concert/507879/High-Parasite-Nailed-To-Obscurity/dBs/" };
const GOGOL = { id: "507689", date: "2027-08-07", title: "Gogol Bordello", venue: "TivoliVredenburg", city: "Utrecht",
  href: "https://www.podiuminfo.nl/concert/507689/Gogol-Bordello/TivoliVredenburg/" };
const REAL = [HIGH_PARASITE, GOGOL];

// A Podiuminfo concert page as the parser reads it: title plus JSON-LD.
function page(c) {
  const ld = { "@type": "MusicEvent", startDate: c.date, location: { name: c.venue, address: { addressLocality: c.city, addressCountry: "NL" } } };
  return "<html><head><title>Concert " + c.title + " in " + c.venue + ", " + c.city + " op " + dutch(c.date) +
    "</title></head><body><script type=\"application/ld+json\">" + JSON.stringify(ld) + "</script></body></html>";
}
const synthetic = (n, date) => ({ id: String(100000 + n), date, title: "Synthetic " + n, venue: "Venue " + n, city: "Utrecht",
  href: "https://www.podiuminfo.nl/concert/" + (100000 + n) + "/Synthetic-" + n + "/Venue/" });

// The queue ChatGPT measured on 18 Dec: 1,200 older unverified concerts
// before 11 April, 3,302 more before 7 August, and 700 after; 700 verified
// concerts in the coming week that are due again; 500 verified and not due.
function world() {
  const concerts = [], details = {};
  let n = 0;
  const spread = (count, from, to) => { const span = Math.max(1, (Date.parse(to) - Date.parse(from)) / DAY);
    for (let i = 0; i < count; i++) concerts.push({ ...synthetic(++n, addDays(from, Math.floor(i * span / count))), backlog: true }); };
  spread(1200, "2026-12-26", "2027-04-10");
  spread(3302, "2027-04-12", "2027-08-06");
  spread(700, "2027-08-08", "2028-06-01");
  const verify = (c, checkedAt) => { details[c.id] = { lineup: [c.title], venue: c.venue, city: c.city, date: c.date, concertId: c.id,
    url: c.href, agendaTitle: c.title, checkedAt: new Date(checkedAt).toISOString(), country: "NL", neutralVersion: 1, parserVersion: 3 }; };
  for (let i = 0; i < 700; i++) { const c = { ...synthetic(++n, addDays("2026-12-19", i % 6)), due: true }; concerts.push(c); verify(c, NOW - 2 * DAY); }
  for (let i = 0; i < 500; i++) { const c = { ...synthetic(++n, addDays("2027-06-01", i % 60)), fresh: true }; concerts.push(c); verify(c, NOW - DAY); }
  return { concerts, details };
}
function index(concerts, checkedAt = NOW - HOUR) {
  const entries = {};
  for (const c of concerts) (entries[c.date] ||= { checkedAt: new Date(checkedAt).toISOString(), candidates: [] })
    .candidates.push({ concertId: c.id, href: c.href, rawTitle: c.title });
  for (let d = START; d <= END; d = addDays(d, 1)) entries[d] ||= { checkedAt: new Date(checkedAt).toISOString(), candidates: [] };
  return entries;
}
function server(concerts) {
  const byUrl = new Map(concerts.map(c => [c.href, c])), requested = [];
  return { requested, fetcher: async url => { requested.push(url); const c = byUrl.get(url); if (!c) throw Error("offline"); return page(c); } };
}
const record = (concerts, legacyAt) => ({ legacyAt, ids: Object.fromEntries(concerts.map(c => [c.id, legacyAt])) });
const run = (opts) => collectNeutralPodium({ startDate: START, endDate: END, now: NOW, maxDetailRequests: 2000, countries: ["NL", "BE"], ...opts });

test("the old date-only queue really left Gogol Bordello behind (baseline of the bug)", async () => {
  const { concerts, details } = world();
  const all = [...concerts, ...REAL];
  const order = all.filter(c => !details[c.id]).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id, "en", { numeric: true }));
  assert.equal(order.findIndex(c => c.id === HIGH_PARASITE.id) + 1, 1201);
  assert.equal(order.findIndex(c => c.id === GOGOL.id) + 1, 4504);
  // Without a first-seen record everything is backlog: Gogol is not reached.
  const s = server(all);
  const r = await run({ dayCacheEntries: index(all), details, fetcher: s.fetcher });
  assert.equal(r.stats.requests, 2000);
  assert.ok(s.requested.includes(HIGH_PARASITE.href));
  assert.ok(!s.requested.includes(GOGOL.href));
});

test("new announcements are verified in the same run, whatever their concert date, and no lane is starved", async () => {
  const { concerts, details } = world();
  const all = [...concerts, ...REAL];
  const s = server(all);
  const r = await run({ dayCacheEntries: index(all), details, firstSeen: record(concerts, NOW - 17 * DAY), fetcher: s.fetcher });
  assert.equal(r.stats.requests, 2000, "the 2,000-request limit is unchanged");
  assert.deepEqual(s.requested.slice(0, 2).sort(), [GOGOL.href, HIGH_PARASITE.href].sort(), "new announcements go first");
  const q = r.stats.queues;
  assert.equal(q.newlySeen, 2);
  assert.deepEqual([q.fresh.pending, q.fresh.selected], [2, 2]);
  assert.deepEqual([q.refresh.pending, q.refresh.selected], [700, 700], "every due refresh of the coming week still runs");
  assert.equal(q.backlog.selected, 1298, "the backlog drains with everything left");
  assert.equal(q.backlog.pending, 5202);
  for (const c of REAL) {
    const e = r.events.find(x => x.sourceId === c.id);
    assert.ok(e, c.title + " is published");
    assert.equal(e.date, c.date); assert.equal(e.venue, c.venue); assert.equal(e.city, "Utrecht"); assert.equal(e.country, "NL");
    assert.equal(e.stale, false); assert.equal(e.sourceUrl, c.href);
    assert.ok(r.firstSeen.ids[c.id] === NOW && r.firstSeen.ids[c.id] > r.firstSeen.legacyAt);
  }
  assert.deepEqual(r.events.find(x => x.sourceId === HIGH_PARASITE.id).lineup, ["High Parasite", "Nailed To Obscurity"]);
  assert.deepEqual(r.events.find(x => x.sourceId === GOGOL.id).lineup, ["Gogol Bordello"]);
  // The record keeps exactly the ids listed now; it holds public ids and times only.
  assert.equal(Object.keys(r.firstSeen.ids).length, all.length);
  assert.ok(Object.values(r.firstSeen.ids).every(Number.isFinite));
});

test("an unverified new concert keeps its priority after 72 hours, oldest announcement first", async () => {
  const { concerts } = world();
  const backlog = concerts.filter(c => c.backlog);
  let n = 900000;
  const wave = (count, from) => Array.from({ length: count }, (_, i) => ({ ...synthetic(++n, addDays(from, i % 200)) }));
  const first = [...wave(2499, "2026-12-20"), GOGOL];            // 2,500 announced at once, Gogol among them
  const s1 = server([...backlog, ...first]);
  const r1 = await run({ dayCacheEntries: index([...backlog, ...first]), firstSeen: record(backlog, NOW - 17 * DAY), fetcher: s1.fetcher });
  assert.equal(r1.stats.queues.fresh.selected, 2000 - Math.floor(2000 * LANE_SHARE.backlog));
  assert.equal(r1.stats.queues.backlog.selected, 400, "the backlog keeps its guaranteed share");
  assert.ok(!s1.requested.includes(GOGOL.href), "Gogol did not fit this time (latest date in the wave)");
  assert.equal(r1.stats.queues.fresh.pending, 2500);
  // Four days later (past 72 h) 300 newer concerts are announced too.
  const later = NOW + 4 * DAY, second = wave(300, "2027-01-05");
  const all = [...backlog, ...first, ...second];
  const s2 = server(all);
  const r2 = await collectNeutralPodium({ startDate: START, endDate: END, now: later, maxDetailRequests: 2000, countries: ["NL", "BE"],
    dayCacheEntries: index(all, later - HOUR), details: r1.details, attempts: r1.attempts, firstSeen: r1.firstSeen, fetcher: s2.fetcher });
  assert.equal(r2.firstSeen.ids[GOGOL.id], NOW, "first-seen time is never reset");
  assert.ok(s2.requested.includes(GOGOL.href), "still treated as new and verified now");
  assert.ok(r2.events.some(e => e.sourceId === GOGOL.id));
  const older = first.filter(c => !s1.requested.includes(c.href)).map(c => c.href);
  assert.equal(older.length, 900);
  assert.deepEqual(s2.requested.slice(0, older.length).sort(), older.sort(), "the 900 carried over come before the newer 300");
  assert.equal(r2.stats.queues.fresh.pending, 1200);
  assert.equal(r2.stats.queues.fresh.selected, 1200);
  const q2 = r2.stats.queues;
  assert.ok(q2.refresh.selected > 0 && q2.refresh.selected === q2.refresh.pending, "near concerts checked four days ago are refreshed");
  assert.equal(q2.backlog.selected, 2000 - 1200 - q2.refresh.selected, "the backlog gets the rest");
  assert.ok(q2.backlog.selected >= 400);
});

test("waiting time decides the remaining requests between refresh and backlog", () => {
  const item = (id, date, waitingSince, extra = {}) => ({ id: String(id), date, waitingSince, ...extra });
  const refresh = Array.from({ length: 50 }, (_, i) => item(i + 1, "2027-01-01", NOW - 30 * DAY, { overdue: 2 }));
  const backlog = Array.from({ length: 50 }, (_, i) => item(i + 100, "2027-01-01", NOW - 10 * DAY));
  let p = selectDue({ fresh: [], refresh, backlog }, 60);
  assert.deepEqual(p.take, { fresh: 0, refresh: 48, backlog: 12 }, "refresh waited longer: it takes the rest after the backlog guarantee");
  p = selectDue({ fresh: [], refresh: refresh.map(r => ({ ...r, waitingSince: NOW - DAY })), backlog }, 60);
  assert.deepEqual(p.take, { fresh: 0, refresh: 21, backlog: 39 }, "backlog waited longer: it takes the rest after both guarantees");
  // Huge queues everywhere: every lane gets at least its share.
  const many = (k, w) => Array.from({ length: 5000 }, (_, i) => item(k + i, "2027-02-01", w, { overdue: 1 }));
  p = selectDue({ fresh: many(1, NOW), refresh: many(10001, NOW - DAY), backlog: many(20001, NOW - 30 * DAY) }, 2000);
  assert.equal(p.take.fresh + p.take.refresh + p.take.backlog, 2000);
  assert.ok(p.take.fresh >= 800 && p.take.refresh >= 700 && p.take.backlog >= 400, JSON.stringify(p.take));
  // Small budgets still serve every lane that has work, in lane order.
  assert.deepEqual(selectDue({ fresh: many(1, NOW), refresh: many(10001, NOW), backlog: many(20001, NOW) }, 3).take, { fresh: 1, refresh: 1, backlog: 1 });
  assert.deepEqual(selectDue({ fresh: [], refresh: [], backlog: [] }, 2000).selected, []);
});

test("a changed agenda entry of a verified concert is re-verified before routine refreshes", async () => {
  const { concerts, details } = world();
  const hp = { ...HIGH_PARASITE };
  details[hp.id] = { lineup: ["High Parasite"], venue: hp.venue, city: hp.city, date: hp.date, concertId: hp.id, url: hp.href,
    agendaTitle: "High Parasite", checkedAt: new Date(NOW - DAY).toISOString(), country: "NL", neutralVersion: 1 };
  const all = [...concerts, hp];               // the agenda now also lists the support act
  const s = server(all);
  const r = await run({ dayCacheEntries: index(all), details, firstSeen: record(all, NOW - 17 * DAY), maxDetailRequests: 10, fetcher: s.fetcher });
  assert.equal(s.requested[0], hp.href);
  assert.deepEqual(r.events.find(e => e.sourceId === hp.id).lineup, ["High Parasite", "Nailed To Obscurity"]);
});

test("switching over: the first-seen record starts from earlier stored day indexes, so recent announcements stay new", async () => {
  const { concerts, details } = world();
  const ids = list => list.map(c => c.id);
  const t0 = Date.parse("2026-12-05T13:00:00Z"), tGogol = Date.parse("2026-12-16T17:33:46Z"), tHp = Date.parse("2026-12-17T13:11:50Z");
  // What git history of data/podiuminfo-day-cache.json returns, newest first.
  const shas = { [tHp]: "c".repeat(40), [tGogol]: "b".repeat(40), [t0]: "a".repeat(40) };
  const files = { [shas[t0]]: concerts, [shas[tGogol]]: [...concerts, GOGOL], [shas[tHp]]: [...concerts, GOGOL, HIGH_PARASITE] };
  const git = async args => args[0] === "log"
    ? [tHp, tGogol, t0].map(t => shas[t] + " " + t / 1000).join("\n") + "\n"
    : JSON.stringify({ entries: index(files[args[1].split(":")[0]]) });
  const stored = { entries: index([...concerts, GOGOL, HIGH_PARASITE], tHp) };
  const snapshots = await dayIndexSnapshots({ stored, now: NOW, git });
  const seeded = seedFirstSeen(snapshots, NOW);
  assert.equal(seeded.legacyAt, t0);
  assert.equal(seeded.ids[GOGOL.id], tGogol);
  assert.equal(seeded.ids[HIGH_PARASITE.id], tHp);
  assert.ok(ids(concerts).every(id => seeded.ids[id] === t0));
  // First run after the switch: the cache has no record yet.
  const all = [...concerts, ...REAL], s = server(all);
  const fetchers = { podiumFetcher: s.fetcher, festivalFetcher: async () => { throw Error("offline"); }, officialFetcher: async () => { throw Error("offline"); } };
  const r = await buildDailyCatalogue({ entries: index(all), previous: { version: 1, details, attempts: {} }, startDate: START, endDate: END,
    countries: ["NL", "BE"], now: NOW, fetchers, seedSnapshots: snapshots });
  assert.deepEqual(s.requested.slice(0, 2), [GOGOL.href, HIGH_PARASITE.href], "oldest announcement first");
  assert.equal(r.cache.firstSeen.legacyAt, t0);
  assert.equal(r.cache.firstSeen.ids[GOGOL.id], tGogol);
  assert.ok(REAL.every(c => r.catalogue.events.some(e => e.sourceId === c.id)));
  // Without git history the stored index alone is the baseline.
  const alone = await dayIndexSnapshots({ stored, now: NOW, git: async () => { throw Error("no git"); } });
  assert.equal(alone.length, 1);
  const s2 = server([...all, synthetic(99999, "2027-09-01")]);
  const r2 = await buildDailyCatalogue({ entries: index([...all, synthetic(99999, "2027-09-01")]), previous: { version: 1, details, attempts: {} },
    startDate: START, endDate: END, countries: ["NL", "BE"], now: NOW, fetchers: { ...fetchers, podiumFetcher: s2.fetcher }, seedSnapshots: alone });
  assert.equal(s2.requested[0], synthetic(99999, "2027-09-01").href, "an id the stored index did not have is new");
  assert.equal(r2.catalogue.coverage.podiuminfo.queues.fresh.selected, 1);
  // A later run keeps the stored record and ignores snapshots.
  const r3 = await buildDailyCatalogue({ entries: index(all), previous: r.cache, startDate: START, endDate: END, countries: ["NL", "BE"],
    now: NOW + DAY, fetchers: { ...fetchers, podiumFetcher: server(all).fetcher }, seedSnapshots: [{ at: NOW, ids: [] }] });
  assert.equal(r3.cache.firstSeen.legacyAt, t0);
});

test("once verified, both concerts are in the published catalogue and in the recommendations", async () => {
  const { concerts, details } = world();
  const all = [...concerts, ...REAL], s = server(all);
  const fetchers = { podiumFetcher: s.fetcher, festivalFetcher: async () => { throw Error("offline"); }, officialFetcher: async () => { throw Error("offline"); } };
  const { catalogue } = await buildDailyCatalogue({ entries: index(all), previous: { version: 1, details, attempts: {}, firstSeen: record(concerts, NOW - 17 * DAY) },
    startDate: START, endDate: END, countries: ["NL", "BE"], now: NOW, fetchers });
  for (const c of REAL) assert.ok(catalogue.events.some(e => e.source === "podiuminfo" && e.sourceId === c.id && e.stale === false));
  // The published file stays neutral: no listening or match fields.
  assert.ok(catalogue.events.every(e => !("match" in e) && !("score" in e) && !("artist" in e)));
  // The owner's private ranking, with the real discovery settings.
  const config = JSON.parse(readFileSync(new URL("../data/config.json", import.meta.url), "utf8"));
  const weeks = n => Object.fromEntries(Array.from({ length: 20 }, (_, i) => [addDays("2026-12-13", -7 * i), n]));
  const series = { meta: { source: "lde", artistsComplete: true, backfillComplete: true },
    artists: { a: { name: "High Parasite", weeks: weeks(17) }, b: { name: "Gogol Bordello", weeks: weeks(4) }, c: { name: "Someone Else", weeks: weeks(30) } } };
  const ranking = rankVaultCatalogue({ catalogue, series, config, today: START, similarityEntries: [], now: NOW });
  for (const c of REAL) {
    const e = ranking.events.find(x => x.sourceId === c.id);
    assert.ok(e, c.title + " is recommended");
    assert.equal(e.match.matchedBy, "direct");
    assert.ok(e.match.score >= config.discovery.minScoreToShow);
  }
  assert.equal(ranking.events.find(x => x.sourceId === HIGH_PARASITE.id).artist, "High Parasite");
  assert.equal(ranking.events.length, 2, "unrelated synthetic concerts are not recommended");
  // Before verification (no detail fetched) neither would be recommended.
  const before = await buildDailyCatalogue({ entries: index(all), previous: { version: 1, details, attempts: {} }, startDate: START, endDate: END,
    countries: ["NL", "BE"], now: NOW, fetchers: { ...fetchers, podiumFetcher: server(all).fetcher }, requestBudget: 0 });
  assert.equal(rankVaultCatalogue({ catalogue: before.catalogue, series, config, today: START, similarityEntries: [], now: NOW }).events.length, 0);
});
