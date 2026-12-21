// styles.js — the Ink & Strata stylesheets and fonts, loaded on demand.
// Shared by the entity pages (index.js) and the 2.0 shell (shell.js).

export const INK_V = "memory-spotify-20261221";
export const FONT_URL = "https://fonts.googleapis.com/css2?family=Libre+Caslon+Display&family=Libre+Caslon+Text:ital,wght@0,400;0,700;1,400&family=EB+Garamond:ital,wght@0,400;0,600;1,400&family=Big+Shoulders+Display:wght@700;800&family=Fira+Sans+Extra+Condensed:wght@700&display=swap";

export function addStylesheet(doc, href, id) {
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

/** The design system and the entity-page layer; fonts swap in when they arrive. */
export function loadInkStyles(doc, extra = []) {
  void addStylesheet(doc, FONT_URL, "ink-fonts");
  return Promise.all([
    addStylesheet(doc, `css/ink-strata.css?v=${INK_V}`, "ink-strata-css"),
    addStylesheet(doc, `css/ink-pages.css?v=${INK_V}`, "ink-pages-css"),
    ...extra.map(([href, id]) => addStylesheet(doc, `${href}?v=${INK_V}`, id)),
  ]);
}
