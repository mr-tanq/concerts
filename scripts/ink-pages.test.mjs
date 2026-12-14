// Unified pages (Master Spec §13.7): Artist, Night, Place and Period pages
// hold everything the classic sheets did, sections and explanations fold,
// the Year in Record plays from the Years, and Classic stays as it was.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { parseRoute, routeHash } from "../js/ink/preview.js";
import { printOpen } from "../js/ink/ui.js";
import { cityId } from "../js/ink/story-routes.js";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const fnBody = (src, head) => {
  const i = src.indexOf(head);
  assert.ok(i >= 0, head);
  let depth = 0;
  for (let j = src.indexOf("{", i + head.length); j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(i, j + 1);
  }
  throw new Error(`unbalanced: ${head}`);
};

test("places: venue, city and country are page kinds; their keys round-trip through the address", () => {
  for (const [kind, id] of [["venue", "TivoliVredenburg"], ["city", "Utrecht|Netherlands"], ["country", "Netherlands"]]) {
    const hash = routeHash({ kind, id });
    assert.deepEqual(parseRoute(hash), { kind, id }, hash);
  }
  assert.equal(cityId({ city: "Athens", country: "GR" }), "Athens|Greece");
  assert.equal(cityId({ country: "GR" }), "", "no city, no page");
});

test("night page: every tool of the classic sheet, through the same functions; nothing left behind a 'more' door", () => {
  const night = read("js/ink/night-page.js");
  assert.doesNotMatch(night, /openClassic/);
  for (const hook of ["ctx.mount.lineup(", "ctx.mount.photoFix(", "ctx.mount.removal(", "ctx.mount.share(", "ctx.write.unplan(", "ctx.nightFacts?.("]) assert.ok(night.includes(hook), hook);
  // The note keeps the whole classic note: a text area, no length limit.
  assert.match(night, /<textarea id="ink-note-in"/);
  assert.doesNotMatch(night.match(/<textarea[^>]*>/)[0], /maxlength/);
  const app = read("js/app.js");
  const ctx = fnBody(app, "function inkContext()");
  for (const fn of ["renderLineupPicker(host, status, c, artistsOf(c))", "mountPhotoFix(host, photoNode, c)", "mountArchiveRemoval(host, c,", "shareConcertImage(", "timesSeenStatement(c)", "workDayBadge(c)", "unplanConcertRemote(planned)"]) assert.ok(ctx.includes(fn), fn);
});

test("classic stays as it was: nights and artists open their pages only in the Ink & Strata shell", () => {
  const app = read("js/app.js");
  assert.match(fnBody(app, "function openNight(c)"), /if \(inkShell && c\?\.id && inkFindNight\(c\.id\)\) \{ openInk\(\{ kind: "night", id: c\.id \}\); return; \}\s*openSheet\(c\);/);
  assert.match(app, /artistPage: \(name\) => \{ if \(!inkShell \|\| !name\) return false;/);
  // Support Discovery opens nights the same way.
  assert.match(app, /openConcert: openNight,/);
  assert.doesNotMatch(app, /openConcert: openSheet/);
  const identity = read("js/identity.js");
  assert.match(fnBody(identity, "export function openArtistSheet(artistName)"), /^export function openArtistSheet\(artistName\) \{\s*\/\/[^\n]*\n\s*if \(renderDeps\?\.artistPage\?\.\(artistName\)\) return;/);
  // The classic sheet itself is untouched: its tools are still mounted there.
  const sheet = fnBody(app, "function openSheet(c)");
  for (const part of ["renderLineupPicker(", "mountPhotoFix(", "mountArchiveRemoval(", "mountConcertShare(", "unplanConcertRemote(planned)", 'inkDoor("Night page"']) assert.ok(sheet.includes(part), part);
  // Classic's Self keeps the Year in Record; only the shell takes it to the Years.
  assert.match(fnBody(app, "function mountSelfWrapped(selfPanel)"), /selfPanel\.appendChild\(selfWrappedRoot\);/);
  assert.match(fnBody(app, "function arrangeInkSelf(selfPanel, hasIdentity)"), /n !== selfWrappedRoot/);
});

test("the Year in Record plays from a Year and from Story's Years, once its index is read", () => {
  assert.match(read("js/ink/artifacts.js"), /ctx\.wrapped\.open\(id\)/);
  assert.match(read("js/ink/story-page.js"), /ctx\.wrapped\.open\("all"\)/);
  const open = fnBody(read("js/app.js"), "async function inkOpenWrapped(year)");
  assert.match(open, /if \(ldeMode === "off"\) return false;/);
  assert.match(open, /\["idle", "loading"\]\.includes\(api\.state\.phase\)/);
  // Escape on the deck closes the deck, not the page under it.
  assert.match(read("js/ink/index.js"), /if \(doc\.querySelector\("\.wr-player"\)\) return;/);
});

test("printing opens every fold, then puts each back", () => {
  const listeners = {};
  const win = { addEventListener: (t, fn) => { listeners[t] = fn; } };
  const a = { open: false }, b = { open: false };
  const root = { querySelectorAll: () => [a, b] };
  printOpen(root, win);
  listeners.beforeprint();
  assert.deepEqual([a.open, b.open], [true, true]);
  listeners.afterprint();
  assert.deepEqual([a.open, b.open], [false, false]);
});

test("sections fold inside their <section>; explanations fold under 'How to read this'", () => {
  const ui = read("js/ink/ui.js");
  const fin = fnBody(ui, "export function finishPage(page, { closed = [], sectionsToo = true } = {})");
  assert.match(fin, /How to read this/);
  assert.match(fin, /p\.ink-legend:not\(\[role\]\)/, "status lines never fold");
  assert.match(fin, /s\.append\(fold\)/, "the section element stays, so kept references still work");
  assert.match(fin, /data-nofold/);
  const index = read("js/ink/index.js");
  assert.equal((index.match(/finishPage\(view\.node, view\.fold\)/g) || []).length, 2, "every page, eager or lazy");
});

test("mini-player: shown only while playing, never when paused", () => {
  assert.match(read("js/ink/shell.js"), /playing = !label\.idle && label\.playing;/);
});

test("Print: the Year, the annual book and the Passport are print actions", () => {
  assert.match(read("js/ink/story-page.js"), /Print the annual book/);
  assert.match(read("js/ink/places.js"), /Print the Concert Passport/);
  assert.match(read("js/ink/artifacts.js"), /data-print/);
});
