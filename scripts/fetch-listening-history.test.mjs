import test from "node:test";
import assert from "node:assert/strict";
import { mergeWeekIntoStore } from "./fetch-listening-history.mjs";

test("a new weekly chart adds plays without replacing earlier weeks", () => {
  const store = {
    artists: {
      artist: { name: "Artist", weeks: { "2026-11-15": 4 } },
    },
  };

  mergeWeekIntoStore(store, "2026-11-22", [
    { name: "Artist", playcount: 7 },
    { name: "New Artist", playcount: 3 },
    { name: "Unplayed Artist", playcount: 0 },
  ]);

  assert.deepEqual(store.artists.artist.weeks, {
    "2026-11-15": 4,
    "2026-11-22": 7,
  });
  assert.deepEqual(store.artists["new artist"].weeks, { "2026-11-22": 3 });
  assert.equal(store.artists["unplayed artist"], undefined);
});
