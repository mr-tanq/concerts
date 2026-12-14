// router.js — the entity pages of Listening Mirror 2.0, on top of back-nav.js.
//
// Each page pushes ONE history entry through back-nav's overlayOpened(), so
// the phone's Back closes the newest page first, exactly like a sheet, and
// the existing tab / Live view steps underneath are untouched. The page's
// address (#/artist/<key>, #/night/<id>) is written onto that same entry with
// replaceState, so Back also restores the previous address by itself.
//
// Pages stack: Artist → Night → Artist… Going back re-shows the previous page
// as it was (same node, same scroll position), without drawing it again.
//
// Everything the router touches is passed in, so it runs in tests without a
// browser.

import { routeHash, sameRoute } from "./preview.js";

/**
 * @param {object} o
 * @param {HTMLElement} o.root           the full-screen layer pages render into
 * @param {(route, nav) => {node: HTMLElement, title?: string, dispose?: () => void, refresh?: () => void}} o.render
 * @param {(close: () => void) => () => void} o.overlayOpened   back-nav.js
 * @param {(shown: boolean) => void} [o.onShown]   the layer appeared / went away
 * @param {(fn: () => void) => void} [o.transition] DOM swap wrapper (View Transitions)
 */
export function createRouter({ root, render, overlayOpened, onShown = () => {}, transition = (fn) => fn(), origin = () => "",
  history = globalThis.history, location = globalThis.location, doc = globalThis.document }) {
  const stack = [];
  let returnFocus = null;

  const top = () => stack[stack.length - 1] || null;
  const baseUrl = () => `${location.pathname}${location.search}`;

  const titleOfEntry = (e) => e?.titleOf?.() || e?.title || "";

  /** The bar names where Back goes (the page below, or the section) and where Close returns. */
  function labelBar(entry) {
    const from = entry.node.querySelector?.("[data-ink-from]");
    if (from && entry.from) from.textContent = entry.from;
    const home = stack[0]?.from;
    if (home) entry.node.querySelector?.("[data-ink-close]")?.setAttribute("aria-label", `Close and return to ${home}`);
  }

  function show(entry) {
    labelBar(entry);
    root.append(entry.node);
    root.scrollTop = entry.scrollTop || 0;
    const title = entry.titleOf?.() || entry.title;
    if (doc && title) doc.title = `${title} · Listening Mirror`;
    const heading = entry.node.querySelector?.("[data-ink-focus]");
    try { heading?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
  }

  function hide(entry) {
    entry.scrollTop = root.scrollTop;
    entry.node.remove();
  }

  function setShown(shown) {
    root.hidden = !shown;
    onShown(shown);
  }

  function open(route) {
    if (sameRoute(top()?.route, route)) return top();
    const view = render(route, api);
    if (!view?.node) return null;
    const below = top();
    const entry = { route, node: view.node, title: view.title || "", titleOf: view.titleOf, dispose: view.dispose, refresh: view.refresh, scrollTop: 0, closed: null,
      from: below ? titleOfEntry(below) : (origin() || "the app") };
    if (!stack.length) {
      returnFocus = doc?.activeElement || null;
      setShown(true);
    }
    transition(() => {
      const prev = top();
      if (prev) hide(prev);
      stack.push(entry);
      show(entry);
    });
    entry.closed = overlayOpened(() => back(true));
    try { history.replaceState(history.state, "", baseUrl() + routeHash(route)); } catch { /* ignore */ }
    return entry;
  }

  /** Close the newest page. `fromHistory`: Back was pressed (the entry is already gone). */
  function back(fromHistory = false) {
    const entry = stack.pop();
    if (!entry) return;
    if (!fromHistory) entry.closed?.();
    transition(() => {
      hide(entry);
      const prev = top();
      if (prev) show(prev);
    });
    try { entry.dispose?.(); } catch (err) { console.error(err); }
    if (!stack.length) {
      setShown(false);
      if (doc) doc.title = "Listening Mirror";
      try { returnFocus?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      returnFocus = null;
    }
  }

  function closeAll() {
    while (stack.length) back(false);
  }

  /** Draw the visible page again after its data changed, keeping its place. */
  function refresh() {
    const entry = top();
    if (!entry) return;
    if (entry.refresh) { entry.refresh(); return; }
    const view = render(entry.route, api);
    if (!view?.node) return;
    const scroll = root.scrollTop;
    try { entry.dispose?.(); } catch (err) { console.error(err); }
    entry.node.replaceWith(view.node);
    Object.assign(entry, { node: view.node, title: view.title || entry.title, titleOf: view.titleOf, dispose: view.dispose, refresh: view.refresh });
    labelBar(entry);
    root.scrollTop = scroll;
  }

  /** Replace the visible page with another route, without a new Back step. */
  function replace(route) {
    const entry = top();
    if (!entry) return open(route);
    const view = render(route, api);
    if (!view?.node) return null;
    try { entry.dispose?.(); } catch (err) { console.error(err); }
    labelBar({ ...entry, node: view.node });
    transition(() => { entry.node.replaceWith(view.node); });
    Object.assign(entry, { route, node: view.node, title: view.title || "", titleOf: view.titleOf, dispose: view.dispose, refresh: view.refresh });
    root.scrollTop = 0;
    try { history.replaceState(history.state, "", baseUrl() + routeHash(route)); } catch { /* ignore */ }
    return entry;
  }

  /** A page whose content arrived later (a lazy page): name its new bar. */
  function relabel(node) {
    const entry = stack.find((e) => e.node === node || e.node.contains?.(node));
    if (entry) labelBar(entry);
  }

  const api = { open, back: () => back(false), closeAll, refresh, replace, relabel, depth: () => stack.length, current: () => top()?.route || null };
  return api;
}
