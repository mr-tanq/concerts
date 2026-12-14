// unfinished-island.js — Unfinished Business in Live › Discover. Shown only
// when there is at least one artist you play a lot, have never seen live,
// and who has a coming night. `router` is anything with open(route).

import { unfinishedBusiness } from "./unfinished.js";
import { esc, node, icon, sectionLabel, shortDate } from "./ui.js";

export async function mountUnfinished(host, ctx, router) {
  const doc = host.ownerDocument;
  const listening = ctx.listening();
  if (listening.state !== "ready") { host.remove(); return; }
  const catalogue = await ctx.catalogue();
  if (!host.isConnected) return;
  const list = unfinishedBusiness({ timeseries: listening.timeseries, archive: ctx.archive(), seenOf: ctx.seenOf,
    planned: ctx.planned(), catalogue, today: ctx.today(), limit: 5 });
  if (!list.length) { host.remove(); return; }
  const island = node(doc, `<div class="ink-strata ink-island">
    ${sectionLabel("Unfinished business")}
    <p class="ix-lede">You play them a lot. You have never seen them live.</p>
    <ul class="ink-related">${list.map((a) => {
      const next = a.upcoming[0], d = shortDate(next.date);
      const where = next.isFestival && next.festivalName ? next.festivalName : next.venue;
      return `<li><a class="ink-related__door" href="#/artist/${encodeURIComponent(a.key)}" data-artist="${esc(a.key)}">
        <span class="ink-related__name">${esc(a.name)}</span>
        <span class="ink-related__why">${d.day} ${d.month} ${d.year} · ${esc(where)}, ${esc(next.city || "")}${a.upcoming.length > 1 ? ` · +${a.upcoming.length - 1} more` : ""}<br>${esc(a.reason)}</span>${icon("arrow")}</a></li>`;
    }).join("")}</ul>
  </div>`);
  island.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[data-artist]");
    if (!a) return;
    e.preventDefault();
    router.open({ kind: "artist", id: a.dataset.artist });
  });
  host.replaceChildren(island);
}
