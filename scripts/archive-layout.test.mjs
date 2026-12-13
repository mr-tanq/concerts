import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../css/style.css", import.meta.url), "utf8");

test("archive layout defaults to the timeline and remembers the choice on the device", () => {
  assert.match(app, /const ARCHIVE_LAYOUT_KEY = "lm_archive_layout";/);
  assert.match(app, /localStorage\.getItem\(ARCHIVE_LAYOUT_KEY\) === "grid" \? "grid" : "list"/);
  assert.match(app, /catch \{ return "list"; \}/);
  assert.match(app, /localStorage\.setItem\(ARCHIVE_LAYOUT_KEY, archiveLayout\)/);
});

test("the toggle sits beside the archive search and is an accessible button", () => {
  assert.match(app, /class="archive-search-row"/);
  assert.match(app, /class="archive-layout-toggle"[^>]*aria-pressed=/);
});

test("grid mode is a class on the spine, styled as year-grouped tiles", () => {
  assert.match(app, /class="spine\$\{archiveLayout === "grid" \? " is-grid" : ""\}"/);
  assert.match(css, /\.spine\.is-grid \.year-band \{[^}]*grid-template-columns: repeat\(2/);
  assert.match(css, /\.spine\.is-grid \.year-mark \{ grid-column: 1 \/ -1;/);
  assert.match(css, /\.spine\.is-grid \.entry-place \.dot \{ display: none; \}/);
  assert.match(app, /<span class="entry-venue">[^\n]*<span class="entry-city">/);
});
