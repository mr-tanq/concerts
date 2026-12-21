// The owner's setlist edits: model, the setlist job leaving them alone, and
// the atomic save. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  setlistArtistKey, setlistIdentity, draftFrom, moveSong, setsFromDraft,
  applySetlistEdit, restoreSetlist, MAX_SONGS
} from "../js/setlist-edit.js";
import { artistKey, targetIdentity, shouldCheckSetlist, shouldCheckCovers } from "./lib/setlist-resolver.mjs";
import { livedSongCredits, trustedSetlists } from "../js/ink/setlist-lived.js";
import { memorySongs } from "../js/ink/today.js";
import { commitJSONFiles } from "../js/github-transaction.js";

const night = { id: "archived-2019-05-01-band-hall", date: "2019-05-01", venue: "Hall", city: "Utrecht", country: "Netherlands", artist: "Band" };
const exact = () => ({
  artist: "Band", matchType: "exact", matchingVersion: 5, coverMetadataVersion: 1,
  targetIdentity: setlistIdentity(night, "Band"), songCount: 4,
  sourceUrl: "https://www.setlist.fm/setlist/band/2019/hall-1.html", setlistFmId: "1",
  sets: [{ name: "Set", songs: ["One", "Two", "Cover Song"], coverArtists: [null, null, "Other Artist"] },
         { name: "Encore", songs: ["Four"] }],
  checkedAt: "2026-01-01T00:00:00Z",
});
const store = () => ({ $schema: "x", meta: {}, setlists: {
  [night.id]: { artists: { band: exact() } },
  "other-night": { artists: { someone: { artist: "Someone", matchType: "exact", sets: [{ name: "Set", songs: ["X"] }] } } },
} });

test("artist key and identity match the setlist job exactly", () => {
  for (const name of ["Sólstafir", "Oranssi Pazuzu", "AC/DC", "Μπάντα", "  The   Band  ", "Björk & Co."]) {
    assert.equal(setlistArtistKey(name), artistKey(name));
  }
  assert.equal(setlistIdentity(night, "Band"), targetIdentity(night, "Band"));
});

test("a draft starts from the saved setlist, with its cover credits, else one empty set", () => {
  const d = draftFrom(exact());
  assert.deepEqual(d.map((s) => s.name), ["Set", "Encore"]);
  assert.deepEqual(d[0].songs[2], { name: "Cover Song", cover: "Other Artist" });
  assert.deepEqual(draftFrom(null), [{ name: "Set", songs: [] }]);
  assert.deepEqual(draftFrom({ sets: [{ name: "", songs: ["  a  b ", "", null] }] }), [{ name: "Set", songs: [{ name: "a b", cover: null }] }]);
});

test("songs move within a set and across set boundaries; edges are no-ops", () => {
  const d = draftFrom(exact());
  const names = (x) => x.map((s) => s.songs.map((t) => t.name));
  assert.deepEqual(names(moveSong(d, 0, 1, -1)), [["Two", "One", "Cover Song"], ["Four"]]);
  assert.deepEqual(names(moveSong(d, 0, 2, 1)), [["One", "Two"], ["Cover Song", "Four"]]);
  assert.deepEqual(names(moveSong(d, 1, 0, -1)), [["One", "Two", "Cover Song", "Four"], []]);
  assert.deepEqual(names(moveSong(d, 0, 0, -1)), names(d));
  assert.deepEqual(names(moveSong(d, 1, 0, 1)), names(d));
  assert.deepEqual(names(d), [["One", "Two", "Cover Song"], ["Four"]], "the draft itself is not changed");
});

test("stored sets: trimmed, empty songs and sets dropped, covers kept aligned, capped", () => {
  const sets = setsFromDraft([
    { name: " Set ", songs: [{ name: " One " }, { name: "" }, { name: "Cover", cover: "Orig" }] },
    { name: "Encore", songs: [] },
  ]);
  assert.deepEqual(sets, [{ name: "Set", songs: ["One", "Cover"], coverArtists: [null, "Orig"] }]);
  assert.equal(setsFromDraft([{ name: "Set", songs: [{ name: " " }] }]), null);
  const many = setsFromDraft([{ name: "Set", songs: Array.from({ length: MAX_SONGS + 5 }, (_, i) => ({ name: "S" + i })) }]);
  assert.equal(many[0].songs.length, MAX_SONGS);
});

test("an edit becomes the night's setlist and keeps the found one for Restore", () => {
  const s = store();
  const d = moveSong(draftFrom(exact()), 0, 0, 1);
  d[1].songs.push({ name: "Five", cover: null });
  applySetlistEdit(s, night, "Band", d, "2026-12-21T10:00:00Z");
  const r = s.setlists[night.id].artists.band;
  assert.equal(r.matchType, "manual");
  assert.deepEqual(r.sets.map((x) => x.songs), [["Two", "One", "Cover Song"], ["Four", "Five"]]);
  assert.deepEqual(r.sets[0].coverArtists, [null, null, "Other Artist"], "credits move with their songs");
  assert.equal(r.songCount, 5);
  assert.equal(r.targetIdentity, setlistIdentity(night, "Band"));
  assert.equal(r.sourceUrl, exact().sourceUrl, "the source of this very night stays");
  assert.deepEqual(r.manual, { editedAt: "2026-12-21T10:00:00Z", original: exact() });
  assert.deepEqual(s.setlists["other-night"], store().setlists["other-night"], "other nights untouched");

  // A second edit keeps the first original, never the owner's own edit.
  applySetlistEdit(s, night, "Band", [{ name: "Set", songs: [{ name: "Only" }] }], "2026-12-22T10:00:00Z");
  assert.deepEqual(s.setlists[night.id].artists.band.manual.original, exact());

  restoreSetlist(s, night, "Band");
  assert.deepEqual(s.setlists[night.id].artists.band, exact(), "Restore gives back exactly what was found");
});

test("a setlist written from scratch can be removed again, leaving no trace", () => {
  const s = store();
  applySetlistEdit(s, { ...night, id: "new-night" }, "Support", [{ name: "Set", songs: [{ name: "A" }] }], "t");
  assert.equal(s.setlists["new-night"].artists.support.manual.original, null);
  restoreSetlist(s, { ...night, id: "new-night" }, "Support");
  assert.equal(s.setlists["new-night"], undefined);
});

test("a likely setlist from another show can be the start, but its source is not kept", () => {
  const s = store();
  s.setlists[night.id].artists.band = { ...exact(), matchType: "similar-show", sourceUrl: "https://www.setlist.fm/other.html" };
  applySetlistEdit(s, night, "Band", draftFrom(s.setlists[night.id].artists.band), "t");
  const r = s.setlists[night.id].artists.band;
  assert.equal(r.matchType, "manual");
  assert.equal(r.sourceUrl, undefined);
  assert.equal(r.manual.original.matchType, "similar-show");
});

test("the job's older single-result shape is converted, and an empty edit is refused", () => {
  const s = { setlists: { [night.id]: exact() } };
  applySetlistEdit(s, night, "Band", [{ name: "Set", songs: [{ name: "A" }] }], "t");
  assert.equal(s.setlists[night.id].artists.band.matchType, "manual");
  assert.throws(() => applySetlistEdit(store(), night, "Band", [{ name: "Set", songs: [] }]), /at least one song/);
  assert.throws(() => applySetlistEdit({ setlists: [] }, night, "Band", draftFrom(exact())), /Invalid/);
});

test("the setlist job never re-checks or replaces an edited setlist", () => {
  const s = store();
  applySetlistEdit(s, night, "Band", draftFrom(exact()), "t");
  const r = s.setlists[night.id].artists.band;
  assert.equal(shouldCheckSetlist(r, night, "Band", Date.now()), false);
  assert.equal(shouldCheckCovers(r, night, "Band", Date.now()), false);
  // Unchanged for everything else.
  assert.equal(shouldCheckSetlist(null, night, "Band"), true);
});

test("the edited setlist is shown, credited and used for the memory playlist", () => {
  const s = store();
  applySetlistEdit(s, night, "Band", draftFrom(exact()), "t");
  const shown = trustedSetlists(s.setlists[night.id], night, ["Band"], setlistArtistKey);
  assert.equal(shown.length, 1);
  assert.deepEqual(livedSongCredits(shown[0]).find((x) => x.song === "Cover Song"), { song: "Cover Song", artist: "Other Artist", original: true });
  assert.deepEqual(memorySongs(shown).map((x) => x.name), ["One", "Two", "Cover Song", "Four"]);
});

test("saving is one atomic commit that keeps a concurrent setlist-job change", async () => {
  const P = "data/setlists.json";
  let head = "c0", n = 0, raced = false;
  const commits = new Map([["c0", JSON.stringify(store(), null, 2) + "\n"]]);
  const trees = new Map([["t0", commits.get("c0")]]), treeOf = new Map([["c0", "t0"]]);
  const parents = new Map();
  let publications = 0;
  const request = async (endpoint, o = {}) => {
    if (!endpoint) return { default_branch: "main" };
    if (endpoint === "git/ref/heads/main") return { object: { sha: head } };
    if (endpoint.startsWith("git/commits/")) return { tree: { sha: treeOf.get(endpoint.slice(12)) } };
    if (endpoint.startsWith("contents/")) return { encoding: "base64", content: Buffer.from(commits.get(new URL("http://x/" + endpoint).searchParams.get("ref"))).toString("base64") };
    const body = JSON.parse(o.body);
    if (endpoint === "git/trees") { const t = "t" + ++n; trees.set(t, body.tree[0].content); return { sha: t }; }
    if (endpoint === "git/commits") { const c = "c" + ++n; commits.set(c, trees.get(body.tree)); treeOf.set(c, body.tree); parents.set(c, body.parents[0]); return { sha: c }; }
    if (endpoint === "git/refs/heads/main") {
      if (!raced) {
        raced = true;   // the setlist job publishes another night first
        const other = JSON.parse(commits.get(head));
        other.setlists["job-night"] = { artists: { x: { artist: "X", matchType: "exact", sets: [{ name: "Set", songs: ["Y"] }] } } };
        commits.set("cj", JSON.stringify(other, null, 2) + "\n"); treeOf.set("cj", "tj"); head = "cj";
        throw Object.assign(new Error("conflict"), { status: 422 });
      }
      if (parents.get(body.sha) !== head) throw Object.assign(new Error("conflict"), { status: 422 });
      head = body.sha; publications++; return {};
    }
    throw new Error("unexpected " + endpoint);
  };
  await commitJSONFiles(request, [P], (f) => { applySetlistEdit(f[P], night, "Band", [{ name: "Set", songs: [{ name: "Mine" }] }], "t"); return [P]; }, "edit");
  const final = JSON.parse(commits.get(head));
  assert.equal(publications, 1);
  assert.deepEqual(final.setlists[night.id].artists.band.sets, [{ name: "Set", songs: ["Mine"] }]);
  assert.ok(final.setlists["job-night"], "the job's concurrent change is kept");
  assert.ok(commits.get(head).endsWith("}\n"), "same file format as the job writes");
});

test("the app saves edits through the shared transaction and the Ink night page only", async () => {
  const app = await readFile(new URL("../js/app.js", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("async function saveSetlistRemote("), app.indexOf("async function inkWrite("));
  assert.match(fn, /inkWrite\(\(\) => mutate\(\[SETLISTS\]/);
  const classic = app.slice(app.indexOf("function renderSetlist("), app.indexOf("const SPOTIFY_MARK"));
  assert.doesNotMatch(classic, /applySetlistEdit|setlistEditor|Edit setlist/, "the Classic sheet is unchanged");
  const page = await readFile(new URL("../js/ink/night-page.js", import.meta.url), "utf8");
  assert.match(page, /ctx\.write\.setlist\(c, artist, draft\)/);
  assert.match(page, /ctx\.write\.restoreSetlist\(c, artist\)/);
});
