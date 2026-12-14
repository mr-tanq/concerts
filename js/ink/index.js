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
import { node, pageBar, wireBar, finishPage, printOpen } from "./ui.js";

// Story, the artifacts and Discover load on first use, so an Artist or a
// Night page costs no more than before.
const LAZY = {
  chapter: ["./story-routes.js", "renderChapterPage"],
  time: ["./story-routes.js", "renderTimePage"],
  venue: ["./story-routes.js", "renderVenuePage"],
  city: ["./story-routes.js", "renderCityPage"],
  country: ["./story-routes.js", "renderCountryPage"],
  track: ["./story-routes.js", "renderTrackPage"],
  year: ["./artifacts.js", "renderYearPage"],
  book: ["./artifacts.js", "renderBookPage"],
  passport: ["./artifacts.js", "renderPassportPage"],
  discover: ["./discover.js", "renderDiscoverPage"],
};
export const STORY_CSS = [["css/ink-story.css", "ink-story-css"]];

/** A page whose module arrives later: a holder the router keeps, filled once it has loaded. */
function lazyPage(route, ctx, nav, doc) {
  const [path, fn] = LAZY[route.kind];
  const holder = doc.createElement("div");
  holder.className = "ink-lazy";
  const wait = node(doc, `<article class="ink-page" aria-busy="true">${pageBar("Story")}<p class="ix-faint ink-note" role="status">Opening…</p></article>`);
  wireBar(wait, nav);
  holder.append(wait);
  let view = null, gone = false;
  // Same address as the static imports between these modules (no ?v=), so each loads once.
  Promise.all([import(path), ctx.storyNames?.() ?? {}, loadInkStyles(doc, STORY_CSS)])
    .then(([mod, names]) => {
      if (gone) return;
      view = mod[fn](route.id, { ...ctx, names: names || {} }, nav);
      if (!view?.node) { wait.querySelector(".ink-note").textContent = "This page could not be found."; wait.removeAttribute("aria-busy"); return; }
      finishPage(view.node, view.fold);
      holder.replaceChildren(view.node);
      nav.relabel?.(holder);
      if (view.title && holder.isConnected) doc.title = `${view.title} · Listening Mirror`;
      try { view.node.querySelector("[data-ink-focus]")?.focus({ preventScroll: true }); } catch { /* ignore */ }
    })
    .catch((err) => { console.error(err); if (!gone) { wait.querySelector(".ink-note").textContent = "This page could not load. Check the connection and try again."; wait.removeAttribute("aria-busy"); } });
  return { node: holder, title: "Story", titleOf: () => view?.title || "Story", dispose() { gone = true; try { view?.dispose?.(); } catch (err) { console.error(err); } } };
}

function viewTransition(doc) {
  const reduce = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  return (fn) => {
    if (reduce || typeof doc.startViewTransition !== "function" || doc.hidden) { fn(); return; }
    // A newer transition (closing several pages at once) skips this one:
    // the DOM change still happens, so the skipped promises are not errors.
    try {
      const t = doc.startViewTransition(fn);
      for (const p of [t?.ready, t?.finished, t?.updateCallbackDone]) p?.catch?.(() => {});
    } catch { fn(); }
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

  const behind = () => [...doc.querySelectorAll("body > header.masthead, body > main, body > nav.rail, body > nav.ink-nav, body > #ink-mini, body > #ink-seg")];
  const router = createRouter({
    root,
    overlayOpened,
    transition: viewTransition(doc),
    origin: () => ctx.origin?.() || "",
    onShown(shown) {
      for (const node of behind()) node.inert = shown;
      doc.documentElement.classList.toggle("ink-open", shown);
    },
    render(route, nav) {
      if (ctx.redirect?.(route)) return null;
      if (LAZY[route.kind]) return lazyPage(route, ctx, nav, doc);
      const view = route.kind === "artist" ? renderArtistPage(route.id, ctx, nav)
        : route.kind === "night" ? renderNightPage(route.id, ctx, nav) : null;
      if (view?.node) finishPage(view.node, view.fold);
      return view;
    },
  });

  printOpen(root);

  // Desktop: Escape closes the newest page (unless a sheet sits on top).
  doc.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || root.hidden) return;
    if (doc.getElementById("settings-modal-root")?.childElementCount) return;
    if (doc.querySelector(".wr-player")) return;   // the Year in Record closes itself
    e.preventDefault();
    history.back();
  });

  return router;
}
