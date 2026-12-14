// places.js — Story › Places: every place in one view, two layers.
//
//   Where you've been          the lived atlas: the route of first visits,
//                              every city and its venues (story-routes.js)
//   Where the music comes from the Realm, the same one Classic draws (the
//                              app moves its panel here), and the countries
//                              by artists, plays and nights under it
//
// One Realm: Ink & Strata shows no other. The Passport prints these places.

import { livedAtlas, musicOrigins } from "./story-routes.js";
import { esc, node, icon, routeAttrs, plural, landscapeArt, wireDoors } from "./ui.js";
import { loadInkStyles } from "./styles.js";

export const PLACES_KEY = "lm_ink_places";
export const LAYERS = Object.freeze([["lived", "Where you've been"], ["origins", "Where the music comes from"]]);

export function readLayer(storage = globalThis.localStorage) {
  try { return storage?.getItem(PLACES_KEY) === "origins" ? "origins" : "lived"; } catch { return "lived"; }
}
function writeLayer(v, storage = globalThis.localStorage) { try { storage?.setItem(PLACES_KEY, v); } catch { /* this session only */ } }

/** Draw Places into `host`; `ctx.realm` is the Realm panel to show in the second layer. */
export function renderPlaces(host, ctx) {
  const doc = host.ownerDocument;
  void loadInkStyles(doc, [["css/ink-story.css", "ink-story-css"]]);
  if (!ctx.ready().archive) {
    if (!host.querySelector(".ink-places")) host.replaceChildren(node(doc, `<div class="ink-strata ink-story"><p class="ix-faint ink-note" role="status">Reading your Archive…</p></div>`));
    return;
  }

  let view = host.querySelector(".ink-places");
  if (!view) {
    view = node(doc, `<div class="ink-strata ink-story ink-places">
      <header class="ix-plate ink-story__plate ink-places__plate">
        ${landscapeArt(false)}
        <span class="ix-kicker">Places</span>
        <h2 class="ix-title ink-story__title">Where the nights were, and where the music comes from</h2>
        <p class="ix-subtitle ink-places__counts"></p>
      </header>
      <div class="ink-places__layers" role="group" aria-label="Layer">
        ${LAYERS.map(([id, label]) => `<button type="button" class="ink-places__layer" data-layer="${id}" aria-pressed="false">${esc(label)}</button>`).join("")}
      </div>
      <div class="ink-places__lived" data-layer-body="lived"></div>
      <div class="ink-places__origins" data-layer-body="origins"><div class="ink-places__realm"></div><div class="ink-places__table"></div></div>
      <section class="ink-section">
        <ul class="ink-related">
          <li><a class="ink-related__door" ${routeAttrs("passport", "me")}><span class="ink-related__name">Concert Passport</span><span class="ink-related__why">A stamp for every country, city and venue, ready to print</span>${icon("arrow")}</a></li>
        </ul>
      </section>
    </div>`);
    wireDoors(view, ctx.openRoute);
    view.querySelector(".ink-places__layers").addEventListener("click", (e) => {
      const b = e.target.closest("[data-layer]");
      if (!b) return;
      writeLayer(b.dataset.layer);
      showLayer(view, b.dataset.layer);
    });
    host.replaceChildren(view);
  }

  // The Realm: the classic panel itself, so it keeps every function.
  const realmHost = view.querySelector(".ink-places__realm");
  if (ctx.realm && ctx.realm.parentElement !== realmHost) {
    ctx.realm.classList.remove("tab-panel", "active");
    ctx.realm.classList.add("ink-places__realm-panel");
    ctx.realm.removeAttribute("hidden");
    realmHost.append(ctx.realm);
  }

  const lived = livedAtlas(ctx);
  view.querySelector(".ink-places__counts").textContent = `${plural(lived.nights, "night")} in ${plural(lived.cities, "city", "cities")} and ${plural(lived.countries, "country", "countries")}`;
  view.querySelector(".ink-places__lived").innerHTML = lived.html;
  view.querySelector(".ink-places__table").innerHTML = musicOrigins(ctx);
  showLayer(view, readLayer());
}

function showLayer(view, layer) {
  for (const b of view.querySelectorAll("[data-layer]")) b.setAttribute("aria-pressed", String(b.dataset.layer === layer));
  for (const body of view.querySelectorAll("[data-layer-body]")) body.hidden = body.dataset.layerBody !== layer;
}
