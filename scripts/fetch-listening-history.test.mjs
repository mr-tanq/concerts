import test from "node:test";
import assert from "node:assert/strict";
import { mergeWeekIntoStore } from "./fetch-listening-history.mjs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { computeListeningLife, renderListeningLife } from "../js/self-timeline.js";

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

for (const failWeek of [false, true]) {
  test(`history ${failWeek ? "failure keeps the fetch timestamp" : "unchanged fetch advances only the fetch timestamp"}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "listening-history-"));
    try {
      await mkdir(path.join(root, "scripts"));
      await mkdir(path.join(root, "data"));
      await copyFile(new URL("./fetch-listening-history.mjs", import.meta.url), path.join(root, "scripts/fetch-listening-history.mjs"));
      const target = path.join(root, "data/listening-timeseries.json");
      const store = {
        $schema: "Listening Mirror Timeseries v1",
        meta: {
          lastUpdated: "2020-01-01T00:00:00.000Z",
          lastFetchedAt: "2020-01-02T00:00:00.000Z",
          weeksFetched: failWeek ? 0 : 1, weeksAvailable: failWeek ? 0 : 1, backfillComplete: !failWeek,
          doneWeeks: failWeek ? [] : ["1700000000"], weekStarts: failWeek ? [] : ["2023-11-14"]
        },
        artists: {}
      };
      await writeFile(target, JSON.stringify(store));
      const mock = `
        const timer = globalThis.setTimeout;
        globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms >= 10000 ? ms : 0, ...args);
        globalThis.fetch = async url => new URL(url).searchParams.get("method") === "user.getweeklychartlist"
          ? { ok: true, json: async () => ({ weeklychartlist: { chart: [{ from: "1700000000", to: "1700600000" }] } }) }
          : { ok: false, status: 500 };
      `;
      const proc = spawnSync(process.execPath, [
        "--import", "data:text/javascript," + encodeURIComponent(mock),
        path.join(root, "scripts/fetch-listening-history.mjs")
      ], { encoding: "utf8", timeout: 15000, env: { LASTFM_USER: "test", LASTFM_API_KEY: "test-key" } });
      assert.equal(proc.status, 0, proc.stderr);
      const result = JSON.parse(await readFile(target, "utf8"));
      assert.equal(result.meta.lastUpdated, store.meta.lastUpdated);
      if (failWeek) assert.equal(result.meta.lastFetchedAt, store.meta.lastFetchedAt);
      else assert.ok(Date.parse(result.meta.lastFetchedAt) > Date.parse(store.meta.lastFetchedAt));
      assert.equal(computeListeningLife(result, []).lastFetchedAt, result.meta.lastFetchedAt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("history freshness remains distinct from data update time without exposing diagnostics in the UI", () => {
  const life = computeListeningLife({ meta: {
    weekStarts: [], lastUpdated: "2020-01-01T00:00:00.000Z",
    lastFetchedAt: "2020-01-02T00:00:00.000Z"
  } }, []);
  const root = { innerHTML: "", appendChild(html) { this.html = html; } };
  renderListeningLife(root, life, { el: html => html, esc: String });
  assert.equal(life.lastFetchedAt, "2020-01-02T00:00:00.000Z");
  assert.equal(life.lastUpdated, "2020-01-01T00:00:00.000Z");
  assert.match(root.html, /Not enough listening history yet/);
  assert.doesNotMatch(root.html, /History fetched|data updated|2020-01-0[12]/);
});
