// Seeking in the Mirror progress bar: the timing rules that keep the bar
// from lagging or jumping back after a seek.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { seekFraction, seekTargetMs, formatPlaybackTime, acceptPolledPosition, SEEK_GRACE_MS } from "../js/mirror-seek.js";

test("a touch maps to a position on the bar, clamped to its ends", () => {
  const rect = { left: 100, width: 200 };
  assert.equal(seekFraction(200, rect), 0.5);
  assert.equal(seekFraction(50, rect), 0);
  assert.equal(seekFraction(400, rect), 1);
  assert.equal(seekFraction(200, { left: 0, width: 0 }), 0);
});

test("a seek never lands on the very end (which would skip the track)", () => {
  assert.equal(seekTargetMs(0.5, 200000), 100000);
  assert.equal(seekTargetMs(1, 200000), 199000);
  assert.equal(seekTargetMs(-1, 200000), 0);
  assert.equal(seekTargetMs(0.5, 0), 0);
});

test("times read like a player", () => {
  assert.equal(formatPlaybackTime(0), "0:00");
  assert.equal(formatPlaybackTime(65999), "1:05");
  assert.equal(formatPlaybackTime(544000), "9:04");
  assert.equal(formatPlaybackTime(NaN), "0:00");
});

test("after a seek, a stale polled position is ignored until it agrees or the grace ends", () => {
  const pending = { targetMs: 120000, atMs: 1000 };
  // Spotify still reports the old place one second later: keep the seek.
  assert.equal(acceptPolledPosition({ polledMs: 30000, expectedMs: 121000, pending, nowMs: 2000 }), false);
  // Spotify caught up: accept (and the seek is confirmed).
  assert.equal(acceptPolledPosition({ polledMs: 121400, expectedMs: 121000, pending, nowMs: 2000 }), true);
  // After the grace period the player is the truth again, whatever it says.
  assert.equal(acceptPolledPosition({ polledMs: 30000, expectedMs: 125000, pending, nowMs: 1000 + SEEK_GRACE_MS }), true);
  // Without a seek, every polled position is taken.
  assert.equal(acceptPolledPosition({ polledMs: 5000, expectedMs: 90000, pending: null, nowMs: 2000 }), true);
});

test("Mirror wires seeking only for sources with controls, and seeks through Spotify once on release", () => {
  const mirror = readFileSync(new URL("../js/mirror.js", import.meta.url), "utf8");
  assert.match(mirror, /state\.controlsSupported \? " is-seekable" : ""/);
  assert.match(mirror, /if \(state\.controlsSupported\) \{ wireControls\(body\); wireSeek\(body\); \}/);
  assert.match(mirror, /bar\.addEventListener\("pointerup", \(e\) => end\(e, true\)\)/);
  assert.equal((mirror.match(/spotifySeek\(/g) || []).length, 1);
  const provider = readFileSync(new URL("../js/spotify-listening-provider.js", import.meta.url), "utf8");
  assert.match(provider, /`\/me\/player\/seek\?position_ms=\$\{ms\}`, \{ method: "PUT" \}/);
});
