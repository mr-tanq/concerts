// Ink & Strata design foundation (Listening Mirror 2.0, Phase 0, PR 1).
//
// Guards the promises this PR makes: the design layer exists, uses the
// approved palette under neutral names, meets contrast targets, and does not
// touch the current app.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const css = read("css/ink-strata.css");
const gallery = read("design/ink-strata/index.html");
const sprite = read("assets/ink/icons.svg");

function token(name) {
  const m = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`));
  assert.ok(m, `token ${name} is defined as a hex colour`);
  return m[1].toLowerCase();
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

test("palette: Charcoal · Ivory Ink · Ice Blue tokens exist with the approved values", () => {
  assert.equal(token("--charcoal-0"), "#1d1c1a");
  assert.equal(token("--charcoal-1"), "#262523");
  assert.equal(token("--charcoal-2"), "#2f2d2a");
  assert.equal(token("--ink"), "#e6dacb");
  assert.equal(token("--ink-dim"), "#b8ab9b");
  assert.equal(token("--paper"), "#e7dcc6");
  assert.equal(token("--paper-ink"), "#24221f");
  assert.equal(token("--accent-deep"), "#467f91");
  assert.equal(token("--accent-soft"), "#a7d5e0");
  for (const t of ["--ink-faint", "--accent", "--hair", "--serif", "--poster", "--sans"]) {
    assert.match(css, new RegExp(`${t}:`), `${t} is defined`);
  }
});

test("palette: token names are neutral and copper is gone", () => {
  assert.doesNotMatch(css, /copper/i);
  assert.doesNotMatch(gallery, /copper/i);
  // No custom property is named after a hue.
  assert.doesNotMatch(css, /--(blue|ice|cyan|teal|orange|bronze)\b/);
});

test("palette: text tokens meet WCAG AA on every surface they sit on", () => {
  const surfaces = ["--charcoal-0", "--charcoal-1", "--charcoal-2"].map(token);
  for (const t of ["--ink", "--ink-dim", "--ink-faint", "--accent", "--accent-soft"]) {
    for (const bg of surfaces) {
      const r = contrast(token(t), bg);
      assert.ok(r >= 4.5, `${t} on ${bg} is ${r.toFixed(2)}:1, needs 4.5`);
    }
  }
  assert.ok(contrast(token("--paper-ink"), token("--paper")) >= 7);
  assert.ok(contrast(token("--paper-dim"), token("--paper")) >= 4.5);
  // accent-deep is for fills and large marks only.
  assert.ok(contrast(token("--accent-deep"), token("--charcoal-1")) >= 3);
});

test("accent keeps the Mirror's hue", () => {
  const hue = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  const mirror = hue("#6fd6ea");
  assert.ok(Math.abs(hue(token("--accent")) - mirror) <= 5, "within 5° of the Mirror's #6FD6EA");
});

test("scope: every rule lives under .ink-strata or an ix- class; nothing global", () => {
  assert.doesNotMatch(css, /:root\b/);
  assert.doesNotMatch(css, /(^|[\s,}])(html|body)\s*[{,]/m);
  const selectors = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    // keyframe steps (from/to) are not selectors
    .replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "")
    .replace(/@(media|supports)[^{]+\{/g, "")
    .match(/(^|})\s*([^{}@]+)\{/g)
    .map((s) => s.replace(/^}?\s*/, "").replace(/\{$/, "").trim())
    .filter(Boolean);
  assert.ok(selectors.length > 50);
  for (const sel of selectors) {
    for (const part of sel.split(",")) {
      assert.match(part.trim(), /(\.ink-strata|\.ix-|:where\(\.ink-strata\))/, `selector "${part.trim()}" is scoped`);
    }
  }
});

test("the current app is unchanged: it loads none of the new design files", () => {
  const app = read("index.html");
  assert.doesNotMatch(app, /ink-strata|assets\/ink\//);
  for (const f of ["css/style.css", "css/wrapped.css", "css/self-life.css", "js/app.js"]) {
    assert.doesNotMatch(read(f), /ink-strata|\bix-[a-z]/, `${f} does not reference the new layer`);
  }
});

test("icons: every symbol sits on the 24 grid and every referenced icon exists", () => {
  const ids = [...sprite.matchAll(/<symbol id="([^"]+)" viewBox="([^"]+)"/g)];
  assert.ok(ids.length >= 26, `${ids.length} icons`);
  for (const [, id, vb] of ids) {
    assert.match(id, /^ix-/);
    assert.equal(vb, "0 0 24 24", `${id} uses the 24 grid`);
  }
  const known = new Set(ids.map((m) => m[1]));
  const used = new Set([
    ...[...gallery.matchAll(/icons\.svg#(ix-[a-z-]+)/g)].map((m) => m[1]),
    ...[...gallery.matchAll(/icon\("(ix-[a-z-]+)"/g)].map((m) => m[1]),
  ]);
  const listed = gallery.match(/const ICONS = \[([^\]]+)\]/)[1].match(/"([a-z-]+)"/g).map((s) => `ix-${s.slice(1, -1)}`);
  for (const id of [...used, ...listed]) assert.ok(known.has(id), `${id} exists in the sprite`);
  assert.doesNotMatch(sprite, /<script|on[a-z]+=/i);
});

test("gallery: standalone, phone-ready, no third-party scripts", () => {
  assert.match(gallery, /<meta name="viewport" content="width=device-width,initial-scale=1/);
  assert.match(gallery, /<meta name="robots" content="noindex"/);
  assert.match(gallery, /href="\.\.\/\.\.\/css\/ink-strata\.css/);
  const scripts = [...gallery.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
  for (const attrs of scripts) assert.doesNotMatch(attrs, /\bsrc=/, "inline scripts only");
  const external = [...gallery.matchAll(/(?:href|src)="(https?:[^"]+)"/g)].map((m) => new URL(m[1]).host);
  for (const host of external) assert.ok(["fonts.googleapis.com", "fonts.gstatic.com"].includes(host), host);
});

test("gallery: compares the three accents and the font candidates, Greek included", () => {
  for (const k of ["mirror", "proposal", "tuned"]) assert.match(gallery, new RegExp(`data-accent="${k}"`));
  for (const k of ["caslon", "instrument", "garamond", "noto", "didot"]) assert.match(gallery, new RegExp(`data-serif="${k}"`));
  for (const k of ["shoulders", "fira", "roboto"]) assert.match(gallery, new RegExp(`data-poster="${k}"`));
  for (const k of ["instrument", "caslon", "garamond"]) assert.match(gallery, new RegExp(`data-lyric="${k}"`));
  assert.match(gallery, /Μωρά Στη Φωτιά/);
  assert.match(gallery, /Χατ Τρικ/);
  for (const name of ["Ólafur Arnalds", "Sigur Rós", "Sólstafir", "Hermanos Gutiérrez", "Hamferð", "F.K.Ü.", "Hällas"]) {
    assert.ok(gallery.includes(name), name);
  }
  // Greek text that is set in capitals or as a block is marked so capitals drop accents.
  assert.match(gallery, /lang="el"[^>]*>Ζωντανές εμφανίσεις/);
  assert.match(gallery, /<ul class="ix-reasons" lang="el">/);
});

test("gallery: honest wording and samples marked", () => {
  assert.match(gallery, /no earlier plays recorded/);
  assert.match(gallery, /time not announced/);
  assert.match(gallery, /class="g-sample"/);
  assert.doesNotMatch(gallery, /last\.?fm/i, "no Last.fm in the UI");
  // The sample player only ticks while playing and visible.
  assert.match(gallery, /if \(document\.hidden\) return;/);
});

test("type: initial choice with a Greek-capable face right after each", () => {
  const stack = (name) => css.match(new RegExp(`${name}:\\s*([^;]+);`))[1];
  assert.match(stack("--serif"), /^"Libre Caslon Display", "EB Garamond"/);
  assert.match(stack("--lyric"), /^"Instrument Serif", "EB Garamond"/);
  assert.match(stack("--poster"), /^"Big Shoulders Display", "Fira Sans Extra Condensed"/);
  assert.match(css, /\.ix-quote \{[^}]*var\(--lyric\)/);
});

test("motion respects reduced-motion", () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(gallery, /prefers-reduced-motion: reduce/);
});
