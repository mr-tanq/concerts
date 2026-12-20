import test from "node:test";
import assert from "node:assert/strict";
import { manualArchiveRecord, appendManualArchiveRecord } from "../js/archive-add.js";

const now = "2026-12-20T01:00:00Z";
const options = { today: "2026-12-20", id: "test-id", now };
const input = {
  artist: "Example Artist", date: "2009-12-03", venue: "six d.o.g.s",
  city: "Athens", country: "GR", support: "Guest; Guest; Example Artist",
  url: "https://example.com/event", notes: "A good night.",
};

test("manual record matches Archive shape and preserves supplied facts", () => {
  const record = manualArchiveRecord(input, options);
  assert.equal(record.id, "archived-manual-test-id");
  assert.equal(record.date, input.date);
  assert.equal(record.country, "Greece");
  assert.deepEqual(record.lineup, ["Example Artist", "Guest"]);
  assert.deepEqual(record.supportingArtists, ["Guest"]);
  assert.deepEqual(record.urls, [input.url]);
  assert.equal(record.notes, input.notes);
  assert.equal(record.source, "manual");
  assert.equal(record.importedFromPlannedId, null);
});

test("rejects future dates, impossible dates, incomplete input and unsafe links", () => {
  for (const patch of [
    { date: "2026-12-21" }, { date: "2025-02-29" }, { date: "2026-04-31" },
    { date: "not-a-date" }, { artist: " " }, { venue: "" }, { city: "" },
    { country: "unknown" }, { url: "javascript:alert(1)" }, { url: "https://user:pass@example.com/" }
  ]) {
    assert.throws(() => manualArchiveRecord({ ...input, ...patch }, options));
  }
  assert.equal(manualArchiveRecord({ ...input, date: "2024-02-29" }, options).date, "2024-02-29");
});

test("adds to a current archive without changing other records or metadata", () => {
  const newer = { id: "existing", date: "2020-12-01", artist: "Other" };
  const archive = { meta: { totalConcerts: 1, preserved: true }, concerts: [newer] };
  const record = manualArchiveRecord(input, options);
  appendManualArchiveRecord(archive, record, now);
  assert.deepEqual(archive.concerts, [record, newer]);
  assert.deepEqual(archive.meta, { totalConcerts: 2, preserved: true, lastUpdated: now });
  appendManualArchiveRecord(archive, record, now);
  assert.equal(archive.concerts.length, 2);
});

test("blocks duplicate night on current remote data, including venue aliases", () => {
  const existing = { id: "existing", artist: "EXAMPLE ARTIST", date: input.date,
    venue: "6 D.O.G.S.", city: "Athina", country: "Greece" };
  const archive = { concerts: [existing], meta: { totalConcerts: 1 } };
  const before = structuredClone(archive);
  const record = manualArchiveRecord(input, options);
  assert.throws(() => appendManualArchiveRecord(archive, record, now), /already in your Archive/);
  assert.deepEqual(archive, before);
  const another = manualArchiveRecord({ ...input, date: "2009-12-04" }, options);
  appendManualArchiveRecord(archive, another, now);
  assert.equal(archive.concerts.length, 2);
});
