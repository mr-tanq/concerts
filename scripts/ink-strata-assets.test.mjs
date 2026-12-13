// Ink & Strata engraved artwork (Listening Mirror 2.0, Phase 0, PR 2).
//
// The plates are masks: white with the engraving in the alpha channel, so
// CSS paints them with palette tokens. These tests keep the files, the
// manifest, the stylesheet and the reference page in step.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";

const url = (p) => new URL(`../${p}`, import.meta.url);
const read = (p) => readFileSync(url(p), "utf8");
const manifest = JSON.parse(read("assets/ink/art/manifest.json"));
const css = read("css/ink-strata.css");
const gallery = read("design/ink-strata/index.html");
const names = Object.keys(manifest.files);

// RIFF/WEBP with a VP8X header: flags at byte 20 (0x10 = alpha), canvas
// width-1 and height-1 as 24-bit little-endian at 24 and 27.
function webpInfo(buf) {
  assert.equal(buf.toString("ascii", 0, 4), "RIFF");
  assert.equal(buf.toString("ascii", 8, 12), "WEBP");
  assert.equal(buf.toString("ascii", 12, 16), "VP8X", "extended WebP (needed for alpha)");
  const u24 = (o) => buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16);
  return { alpha: (buf[20] & 0x10) !== 0, width: u24(24) + 1, height: u24(27) + 1 };
}

test("manifest: all 16 masks of Asset Pack 01, with provenance", () => {
  assert.equal(names.length, 16);
  assert.match(manifest.pack, /Asset Pack 01/);
  assert.match(manifest.producedWith, /ChatGPT/);
  for (const [name, f] of Object.entries(manifest.files)) {
    assert.match(name, /^[a-z-]+\.webp$/);
    assert.match(f.sourceSha256, /^[0-9a-f]{64}$/, `${name} records its source hash`);
    assert.ok(["--ink", "--accent", "--art-bg"].includes(f.colour), `${name} is painted with a token`);
    assert.ok(f.role && f.source, name);
  }
  assert.equal(manifest.parallaxMaxPx, 24);
});

test("files: every mask exists, matches the manifest and carries alpha", () => {
  const onDisk = readdirSync(url("assets/ink/art")).filter((f) => f !== "manifest.json").sort();
  assert.deepEqual(onDisk, [...names].sort(), "no extra and no missing files");
  for (const [name, f] of Object.entries(manifest.files)) {
    const buf = readFileSync(url(`assets/ink/art/${name}`));
    assert.equal(buf.length, f.bytes, `${name} size matches the manifest`);
    const info = webpInfo(buf);
    assert.ok(info.alpha, `${name} has an alpha channel`);
    assert.equal(info.width, f.width, `${name} width`);
    assert.equal(info.height, f.height, `${name} height`);
    const square = name === "sun.webp" || name === "moon.webp";
    assert.deepEqual([info.width, info.height], square ? [1024, 1024] : [1536, 1024], name);
    // A guard against shipping an unoptimised export by mistake. Raise it
    // rather than soften the artwork.
    assert.ok(buf.length < 260 * 1024, `${name} is ${Math.round(buf.length / 1024)} KB`);
  }
});

test("stylesheet: every mask is used, by relative path, in landscape order", () => {
  for (const name of names) {
    assert.ok(css.includes(`url("../assets/ink/art/${name}")`), `${name} is referenced in css/ink-strata.css`);
  }
  // Each landscape layer is drawn in the gallery in the manifest's order.
  const classFor = {
    "landscape-sky.webp": "ix-l-sky", "landscape-occlusion-far.webp": "ix-l-occ-far", "landscape-far.webp": "ix-l-far",
    "landscape-occlusion-mid.webp": "ix-l-occ-mid", "landscape-mid.webp": "ix-l-mid",
    "landscape-occlusion-fg.webp": "ix-l-occ-fg", "landscape-fg.webp": "ix-l-fg", "landscape-accent.webp": "ix-l-accent",
  };
  const expected = manifest.landscapeOrder.map((n) => classFor[n]);
  const stacks = [...gallery.matchAll(/<div class="[^"]*ix-art--behind[^"]*"[^>]*>(.*?)<\/div>|<div class="ix-art ix-art--parallax g-depth"[^>]*>(.*?)<\/div>/g)];
  assert.ok(stacks.length >= 3, "landscape used in at least three places");
  for (const m of stacks) {
    const inner = m[1] ?? m[2];
    if (!inner.includes("ix-l-sky")) continue;
    const order = [...inner.matchAll(/ix-l-[a-z-]+/g)].map((x) => x[0]);
    assert.deepEqual(order, expected);
  }
});

test("stylesheet: the colour of each layer follows the manifest", () => {
  const roleClass = { "--ink": "ix-art__layer--ink", "--accent": "ix-art__layer--accent", "--art-bg": "ix-art__layer--occlusion" };
  const classFor = (name) => "ix-" + name.replace(".webp", "")
    .replace(/^landscape-occlusion-/, "l-occ-").replace(/^landscape-/, "l-").replace(/^header-/, "h-");
  for (const [name, f] of Object.entries(manifest.files)) {
    if (name === "sun.webp" || name === "moon.webp") continue;
    const cls = classFor(name);
    const uses = [...gallery.matchAll(new RegExp(`class="ix-art__layer ([a-z_-]+) ${cls}"`, "g"))];
    assert.ok(uses.length > 0, `${cls} is used in the gallery`);
    for (const u of uses) assert.equal(u[1], roleClass[f.colour], `${cls} is painted with ${f.colour}`);
  }
});

test("motion: parallax stays within the tested 24 px and respects reduced motion", () => {
  const drifts = [...css.matchAll(/--drift:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(drifts.length >= 8);
  assert.ok(Math.max(...drifts) <= manifest.parallaxMaxPx);
  assert.match(css, /@supports \(animation-timeline: view\(\)\)\s*\{\s*@media \(prefers-reduced-motion: no-preference\)/);
  // Only transform moves; nothing that repaints the masks.
  const kf = css.match(/@keyframes ix-drift \{([^@]*?)\}\s*\n/)[1];
  assert.doesNotMatch(kf, /mask|background|opacity|filter/);
});

test("real covers and photos are never masked or recoloured", () => {
  assert.doesNotMatch(css, /history-artwork|assets\/artists/);
  assert.match(gallery, /<img src="\.\.\/\.\.\/assets\/history-artwork\/[0-9a-f]+\.webp"/);
});

test("the current app still loads none of the artwork", () => {
  for (const f of ["index.html", "css/style.css", "js/app.js", "sw.js"]) {
    assert.doesNotMatch(read(f), /assets\/ink\//, f);
  }
});

test("pipeline script stays a working tool, not an app dependency", () => {
  const py = read("scripts/ink/build_masks.py");
  assert.match(py, /ALPHA_QUALITY = \d+/);
  const pkg = JSON.parse(read("package.json"));
  assert.doesNotMatch(JSON.stringify(pkg), /pillow|sharp|imagemin/i);
  assert.ok(statSync(url("scripts/ink/build_masks.py")).size < 20000);
});
