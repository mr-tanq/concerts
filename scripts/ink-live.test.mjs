// Night tickets and the Live cards (Master Spec §13.8): a ticket leads with
// the act where the page mixes artists and with the venue on an artist's own
// page; the Live cards are dark tickets whose text never covers the photo.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { nightTicket } from "../js/ink/ui.js";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const lines = (html) => ["venue", "city"].map((k) => html.match(new RegExp(`ix-ticket__${k}">([^<]*)<`))[1]);
const night = { id: "n1", date: "2025-03-14", artist: "Sólstafir", venue: "TivoliVredenburg", city: "Utrecht" };
const fest = { id: "n2", date: "2025-06-20", artist: "Mono", venue: "Fields", city: "Arnhem", isFestival: true, festivalName: "Into the Great Wide Open" };

test("night tickets lead with the act by default: artist, then venue and city, then the date", () => {
  assert.deepEqual(lines(nightTicket(night)), ["Sólstafir", "TivoliVredenburg, Utrecht"]);
  assert.deepEqual(lines(nightTicket(fest)), ["Into the Great Wide Open", "Fields, Arnhem"]);
  assert.deepEqual(lines(nightTicket(night, { title: "Sólstafir + Árstíðir" })), ["Sólstafir + Árstíðir", "TivoliVredenburg, Utrecht"]);
  assert.match(nightTicket(night), /ix-ticket__date">14 /);
});

test("on an artist's own pages the ticket leads with the venue (the artist is known)", () => {
  assert.deepEqual(lines(nightTicket(night, { lead: "venue" })), ["TivoliVredenburg", "Utrecht"]);
  assert.deepEqual(lines(nightTicket(fest, { lead: "venue" })), ["Into the Great Wide Open", "Arnhem"]);
  assert.match(read("js/ink/artist-page.js"), /nightTicket\([^)]*lead: "venue"/);
  // Mixed pages (Year, Chapter, Time, places) keep the default act lead.
  for (const f of ["js/ink/artifacts.js", "js/ink/story-routes.js"]) {
    const calls = read(f).match(/nightTicket\([^)]*\)/g) || [];
    assert.ok(calls.length, f);
  }
  assert.doesNotMatch(read("js/ink/artifacts.js"), /lead: "venue"/, "the Year leads with the act");
});

test("long names wrap to two lines instead of being cut to one", () => {
  const css = read("css/ink-pages.css");
  assert.match(css, /\.ink-ticket \.ix-ticket__venue \{[^}]*white-space: normal[^}]*line-clamp: 2/);
});

test("Live cards: dark ticket, Ink only; the photo sits above the stub, never under it", () => {
  const css = read("css/ink-shell.css");
  const live = css.slice(css.indexOf("/* 3c. Live and Deciding"), css.indexOf("/* Story › Archive"));
  assert.ok(live.length > 500);
  assert.doesNotMatch(live, /--paper|#2f6b7b/, "no beige paper and no old teal in Live");
  for (const sel of [".stage-copy", ".discovery-copy"]) {
    const rule = live.match(new RegExp(`\\${sel} \\{[^}]*\\}`))[0];
    assert.match(rule, /position: relative/, sel);
    assert.match(rule, /var\(--charcoal-1\)/, sel);
    assert.match(rule, /color: var\(--ink\)/, sel);
  }
  assert.match(live, /\.stage \{[^}]*display: flex; flex-direction: column/);
  assert.match(live, /\.discovery-card \{[^}]*display: flex; flex-direction: column/);
  // Every rule is scoped to the Ink shell (the bare .ink-reasons list only exists there).
  for (const rule of live.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((r) => r.trim()).filter(Boolean)) {
    const sel = rule.split("{")[0];
    for (const s of sel.split(",")) assert.match(s.trim(), /^(html\.ink-shell |\.ink-reasons)/, s);
  }
});

test("Live behaviour unchanged: the same Pass / Later / Interested buttons, Listen and The night", () => {
  const app = read("js/app.js");
  for (const b of ['class="act act-no">Pass<', 'class="act act-mid">Later<', 'class="act act-yes">Interested<']) assert.ok(app.includes(b), b);
  const disc = read("js/concert-discovery.js");
  assert.match(disc, /'discovery-listen', 'Listen ↗'/);
  assert.match(disc, /'discovery-night', 'The night →'/);
  // TicketSwap stays a small link, not a button-sized control.
  const css = read("css/ink-shell.css");
  assert.match(css, /\.ink-swap__check \.plain-act \{[^}]*background: none[^}]*text-decoration: underline/);
});
