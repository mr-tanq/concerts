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

const V = "ink-core-20261213";
const FONT_URL = "https://fonts.googleapis.com/css2?family=Libre+Caslon+Display&family=Libre+Caslon+Text:ital,wght@0,400;0,700;1,400&family=EB+Garamond:ital,wght@0,400;0,600;1,400&family=Big+Shoulders+Display:wght@700;800&family=Fira+Sans+Extra+Condensed:wght@700&display=swap";

function addStylesheet(doc, href, id) {
  if (doc.getElementById(id)) return Promise.resolve();
  return new Promise((resolve) => {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.id = id;
    link.onload = link.onerror = () => resolve();
    doc.head.append(link);
  });
}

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
  void addStylesheet(doc, FONT_URL, "ink-fonts");
  await Promise.all([
    addStylesheet(doc, `css/ink-strata.css?v=${V}`, "ink-strata-css"),
    addStylesheet(doc, `css/ink-pages.css?v=${V}`, "ink-pages-css"),
  ]);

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

  const behind = () => [...doc.querySelectorAll("body > header.masthead, body > main, body > nav.rail")];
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
