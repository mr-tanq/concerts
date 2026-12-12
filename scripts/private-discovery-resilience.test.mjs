// Similar artists are optional: a similarity failure never blocks direct
// concert matches in the private Deciding deck. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { loadPrivateDiscovery } from "../js/listening-data/private-concert-discovery.js";

const iso = (d) => d.toISOString().slice(0, 10);
const now = new Date();
const today = iso(now);
const sunday = new Date(now); sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay() - 7);
const later = new Date(now); later.setUTCDate(later.getUTCDate() + 30);
const series = { meta: { source: "lde", artistsComplete: true, backfillComplete: true },
  artists: { "synthetic echo": { name: "Synthetic Echo", weeks: { [iso(sunday)]: 25 } } } };
const config = { discovery: { lookbackDays: 180, minPlaycountToTrack: 5, minScoreToShow: 30, includeSimilarArtists: true },
  location: { homeCountry: "NL", searchCountries: ["NL"], highScoreSearchCountries: ["NL", "BE"], highScoreThreshold: 70 },
  scoring: { weights: { directArtistMatch: 40, listeningFrequency: 25, listeningRecency: 20, distanceBonus: 5, similarArtistMatch: 18 } } };
const event = (id, lineup) => ({ source: "podiuminfo", sourceId: id, date: iso(later), endDate: iso(later), venue: "Venue " + id,
  city: "Utrecht", country: "NL", lineup, sourceUrl: "https://www.podiuminfo.nl/concert/" + id + "/synthetic/", checkedAt: now.toISOString(), stale: false });
const catalogue = { version: 1, startDate: today, endDate: iso(new Date(now.getTime() + 500 * 864e5)), generatedAt: now.toISOString(), complete: false,
  events: [event("1", ["Synthetic Echo"]), event("2", ["Synthetic New"])] };
const similar = [{ seed: "Synthetic Echo", seedId: "1", source: "deezer", state: "ok", fetchedAt: now.toISOString(),
  edges: [{ artist: "Synthetic New", source: "deezer", sourceArtistId: "2" }] }];

function session(similarityEntries, hiddenSuggestions = async () => []) {
  return { mode: "lde", view: { sections: { timeline: "lde" }, timeseries: series },
    auth: { epoch: () => 1, isSignedIn: () => true }, similarityEntries, hiddenSuggestions };
}
function publicFiles(t) {
  t.mock.method(globalThis, "fetch", async (url) => {
    const name = String(url).split("/").pop();
    const body = name === "neutral-concert-catalogue.json" ? catalogue : name === "config.json" ? config : null;
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
  });
}

test("with fresh similarity, direct and similar matches are both ranked", async (t) => {
  publicFiles(t);
  const r = await loadPrivateDiscovery(session(async () => similar), today);
  assert.equal(r.similarity, "ok");
  assert.deepEqual(r.events.map((e) => e.sourceId), ["1", "2"]);
});

for (const [label, read] of [
  ["the similarity RPC fails", async () => { throw new Error("rpc_unavailable"); }],
  ["the similarity read throws synchronously", () => { throw new Error("client_gone"); }],
  ["the similarity read is not a list", async () => ({ error: true })],
  ["the similarity entries are malformed", async () => [{ seed: 42, edges: "nope" }, null]],
]) {
  test(`direct matches still show when ${label}`, async (t) => {
    publicFiles(t);
    const r = await loadPrivateDiscovery(session(read), today);
    assert.deepEqual(r.events.map((e) => e.sourceId), ["1"], "the direct match survives");
    assert.ok(r.events.every((e) => e.match.matchedBy === "direct"));
  });
}

test("hidden suggestions still fail closed (passes must be honoured)", async (t) => {
  publicFiles(t);
  await assert.rejects(loadPrivateDiscovery(session(async () => similar, async () => null), today), /private_discovery_unavailable/);
});
