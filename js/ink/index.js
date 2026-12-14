// index.js — Ink & Strata preview: the full-screen layer for entity pages.
//
// Loaded with a dynamic import only when the preview is on, so with it off
// none of this code, CSS or font is fetched. `ctx` is the app's bridge
// (js/app.js inkContext): data readers, writers and the existing mount
// helpers. Nothing here reads app.js globals directly.

import { createRouter } from "./router.js";
import { renderArtistPage } from "./artist-page.js";
import { renderNightPage } from "./night-page.js";
export { mountUnfinished } from "./unfinished-island.js";

import { loadInkStyles } from "./styles.js";

function viewTransition(doc) {
  const reduce = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  return (fn) => {
    if (reduce || typeof doc.startViewTransition !== "function" || doc.hidden) { fn(); return; }
    try { doc.startViewTransition(fn); } catch { fn(); }
  };
}

export async function mountInk(ctx, { overlayOpened, doc = document } = {}) {
  // The layout needs the design system before the first page is drawn;
  // fonts swap in when they arrive.
  await loadInkStyles(doc);

  let root = doc.getElementById("ink-root");
  if (!root) {
    root = doc.createElement("div");
    root.id = "ink-root";
    root.className = "ink-strata ink-root";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "Listening Mirror");
    root.hidden = true;
    doc.body.append(root);
  }

  const behind = () => [...doc.querySelectorAll("body > header.masthead, body > main, body > nav.rail, body > nav.ink-nav, body > #ink-mini, body > #ink-lenses")];
  const router = createRouter({
    root,
    overlayOpened,
    transition: viewTransition(doc),
    onShown(shown) {
      for (const node of behind()) node.inert = shown;
      doc.documentElement.classList.toggle("ink-open", shown);
    },
    render(route, nav) {
      if (route.kind === "artist") return renderArtistPage(route.id, ctx, nav);
      if (route.kind === "night") return renderNightPage(route.id, ctx, nav);
      return null;
    },
  });

  // Desktop: Escape closes the newest page (unless a sheet sits on top).
  doc.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || root.hidden) return;
    if (doc.getElementById("settings-modal-root")?.childElementCount) return;
    e.preventDefault();
    history.back();
  });

  return router;
}
