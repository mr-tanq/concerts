// preview.js — the Appearance setting (Classic Mirror or Ink & Strata) and
// the entity addresses.
//
// Both experiences are permanent and share every piece of data and service;
// the setting only chooses how the app looks. Classic Mirror (the default):
// nothing of Ink & Strata is loaded. Ink & Strata: the TODAY · LIVE · STORY
// shell and the entity pages (#/artist/<key>, #/night/<id>, …).
//
// The value is a preference, not data, so it lives in localStorage, like the
// LDE flag. The key keeps its first name ("lm_ink_preview" = "on") so a choice
// saved during the preview carries over unchanged. It can be set in Settings,
// from the ⋮ menu, or once with a URL fragment (#ink=on, #ink=off), which is
// removed from the address afterwards.
//
// This file is loaded with the app, so it stays tiny and has no imports.

export const INK_PREVIEW_KEY = "lm_ink_preview";

function safeStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function readInkPreview(storage = safeStorage()) {
  try { return storage?.getItem(INK_PREVIEW_KEY) === "on"; } catch { return false; }
}

export function writeInkPreview(on, storage = safeStorage()) {
  try {
    if (on) storage?.setItem(INK_PREVIEW_KEY, "on");
    else storage?.removeItem(INK_PREVIEW_KEY);
  } catch { /* storage unavailable: readInkPreview reads off */ }
  return readInkPreview(storage);
}

export const APPEARANCES = Object.freeze(["classic", "ink"]);
/** "ink" or "classic" (the default). */
export const readAppearance = (storage = safeStorage()) => (readInkPreview(storage) ? "ink" : "classic");
export const writeAppearance = (value, storage = safeStorage()) => (writeInkPreview(value === "ink", storage) ? "ink" : "classic");

/** Apply a #ink=on / #ink=off fragment once. Returns whether the preview is on. */
export function applyInkPreviewFromHash(loc = globalThis.location, history = globalThis.history, storage = safeStorage()) {
  const m = /^#ink=(on|off)$/.exec(loc?.hash || "");
  if (m) {
    writeInkPreview(m[1] === "on", storage);
    try { history?.replaceState?.(history.state ?? null, "", `${loc.pathname}${loc.search}`); } catch { /* ignore */ }
  }
  return readInkPreview(storage);
}

// ---------- entity addresses ----------
//
// Only the entities this build can open are recognised; any other address is
// ignored (never an error page). Keys and ids are URI-encoded single segments.

export const ROUTE_KINDS = Object.freeze(["artist", "night", "chapter", "time", "venue", "city", "country", "track", "atlas", "year", "book", "passport", "discover"]);

export function parseRoute(hash) {
  const m = /^#\/([a-z]+)\/([^/?#]+)$/.exec(String(hash || ""));
  if (!m || !ROUTE_KINDS.includes(m[1])) return null;
  let id;
  try { id = decodeURIComponent(m[2]); } catch { return null; }
  id = id.trim();
  if (!id || id.length > 200) return null;
  return { kind: m[1], id };
}

export function routeHash(route) {
  if (!route || !ROUTE_KINDS.includes(route.kind) || !route.id) throw new Error("bad_route");
  return `#/${route.kind}/${encodeURIComponent(route.id)}`;
}

export const sameRoute = (a, b) => !!a && !!b && a.kind === b.kind && a.id === b.id;
