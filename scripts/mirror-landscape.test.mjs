import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextLine, currentLine } from "../js/lyrics.js";

const lines = [{ ms: 5000, text: "first" }, { ms: 12000, text: "second" }, { ms: 19000, text: "" }, { ms: 21000, text: "third" }];

test("nextLine: the next sung line, skipping blank pauses", () => {
  assert.equal(nextLine(lines, 0), "first");
  assert.equal(nextLine(lines, 6000), "second");
  assert.equal(currentLine(lines, 13000), "second");
  assert.equal(nextLine(lines, 13000), "third", "the blank pause line is skipped");
  assert.equal(nextLine(lines, 30000), null, "nothing after the last line");
  assert.equal(nextLine(lines, NaN), null);
  assert.equal(nextLine(null, 1000), null);
});

test("landscape Mirror: Ink only, sideways only, Classic stylesheet untouched", () => {
  const ink = readFileSync(new URL("../css/ink-shell.css", import.meta.url), "utf8");
  const classic = readFileSync(new URL("../css/style.css", import.meta.url), "utf8");
  assert.match(ink, /@media \(orientation: landscape\) and \(max-height: 600px\)/);
  assert.match(ink, /#panel-mirror\.ink-mirror \.mirror-lyric-next \{ display: none; \}/, "hidden upright");
  assert.doesNotMatch(classic, /mirror-lyric-next/);
  const mirror = readFileSync(new URL("../js/mirror.js", import.meta.url), "utf8");
  assert.match(mirror, /classList\?\.contains\("ink-shell"\)/, "the next line is only added under Ink");
});
