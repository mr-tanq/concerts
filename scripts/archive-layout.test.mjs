import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../css/style.css", import.meta.url), "utf8");

function layouts(stored) {
  const block = app.slice(app.indexOf("const ARCHIVE_LAYOUT_KEY"), app.indexOf("let archiveLayout = "))
    + app.slice(app.indexOf("let archiveLayout = "), app.indexOf("\n", app.indexOf("let archiveLayout = ")));
  const ctx = vm.createContext({ localStorage: { getItem: () => stored } });
  vm.runInContext(block + "\nthis.result = { archiveLayout, ids: ARCHIVE_LAYOUTS.map((l) => l.id) };", ctx);
  return ctx.result;
}

test("four layouts; the timeline is the default and unknown values fall back to it", () => {
  assert.deepEqual([...layouts(null).ids], ["list", "grid", "grid-small", "wall"]);
  assert.equal(layouts(null).archiveLayout, "list");
  assert.equal(layouts("nonsense").archiveLayout, "list");
  assert.equal(layouts("grid").archiveLayout, "grid");
  assert.equal(layouts("grid-small").archiveLayout, "grid-small");
  assert.equal(layouts("wall").archiveLayout, "wall");
});

test("the choice is remembered on the device", () => {
  assert.match(app, /const ARCHIVE_LAYOUT_KEY = "lm_archive_layout";/);
  assert.match(app, /localStorage\.setItem\(ARCHIVE_LAYOUT_KEY, archiveLayout\)/);
});

test("the button beside the search opens an accessible layout menu", () => {
  assert.match(app, /class="archive-search-row"/);
  assert.match(app, /class="archive-layout-toggle" aria-haspopup="menu" aria-expanded="false"/);
  assert.match(app, /class="archive-layout-menu" role="menu"/);
  assert.match(app, /role="menuitemradio" aria-checked=/);
  assert.match(app, /e\.key === "Escape"/);
});

test("each grid layout is a class on the spine with its own column count", () => {
  assert.match(app, /grid: " is-grid", "grid-small": " is-grid is-grid-small", wall: " is-grid is-wall"/);
  assert.match(css, /\.spine\.is-grid \.year-band \{[^}]*grid-template-columns: repeat\(2/);
  assert.match(css, /\.spine\.is-grid-small \.year-band \{ grid-template-columns: repeat\(3/);
  assert.match(css, /\.spine\.is-wall \.year-band \{ grid-template-columns: repeat\(4/);
  assert.match(css, /\.spine\.is-grid \.year-mark \{ grid-column: 1 \/ -1;/);
});
