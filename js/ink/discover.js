// discover.js — Discover (Master Spec §3.1, §9.2), in two places:
//   Self › Discover    music: artists close to what you play and the ones
//                      you used to play (renderMusicDiscover)
//   Live › Discover    concerts: Unfinished business and the nights coming
//                      up for those artists and the ones you've seen
//                      (renderConcertDiscover)
//   #/discover/<key>   the Rabbit Hole, one hop: the artists related to
//                      <key>; every door is a new hop, so Back walks it up
// Sources are only what the app already keeps: the similarity cache in the
// vault (ListenBrainz / Deezer relations), your listening, the Archive, your
// planned nights and the public concert catalogue. Nothing is invented: no
// relation, no recommendation score, no release that a source does not give.

import { relatedFor, relatedForMany } from "./related.js";
import { upcomingForMany, seenKeys } from "./unfinished.js";
import { mountUnfinished } from "./unfinished-island.js";
import { artistKeys, resolveArtist, seriesFor } from "./artist-identity.js";
import { esc, node, icon, sectionLabel, landscapeArt, pageBar, wireBar, wireDoors, routeAttrs, plural, listeningNote, shortDate, finishPage } from "./ui.js";

const DISCOVER = Object.freeze({ seeds: 25, fewPlays: 20, rows: 12, lapsedMinPlays: 50, lapsedYears: 2, upcoming: 8 });

const totalOf = (s) => Object.values(s?.weeks || {}).reduce((a, n) => a + (Number(n) || 0), 0);
const lastWeekOf = (s) => Object.keys(s?.weeks || {}).filter((w) => s.weeks[w] > 0).sort().at(-1) || null;

/** Your most played artists, all time. */
export function topArtists(ts, n) {
  return Object.values(ts?.artists || {}).filter((a) => a?.name).map((a) => ({ name: a.name, plays: totalOf(a) }))
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, n);
}

/** Related artists of your top artists that you barely play: who links to them, and how much you've played them. */
export function closeToYou(ts, entries, { seeds = DISCOVER.seeds, fewPlays = DISCOVER.fewPlays, limit = DISCOVER.rows, now = Date.now() } = {}) {
  const top = topArtists(ts, seeds);
  const topKeys = new Set(top.flatMap((a) => artistKeys(a.name)));
  const out = new Map();
  const related = relatedForMany(top.map(a => a.name), entries, ts, { limit: 100, now });
  for (const seed of top) {
    for (const r of related.get(seed.name)) {
      if (r.plays >= fewPlays || artistKeys(r.name).some((k) => topKeys.has(k))) continue;
      const row = out.get(r.key) || { key: r.key, name: r.name, plays: r.plays, via: [] };
      row.via.push(seed.name);
      out.set(r.key, row);
    }
  }
  return [...out.values()].sort((a, b) => b.via.length - a.via.length || b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, limit);
}

/** Artists you played a lot and not in the last years. */
export function lapsed(ts, today, { minPlays = DISCOVER.lapsedMinPlays, years = DISCOVER.lapsedYears, limit = 8 } = {}) {
  const cut = `${Number(today.slice(0, 4)) - years}${today.slice(4)}`;
  return Object.values(ts?.artists || {}).filter((a) => a?.name).map((a) => ({ key: artistKeys(a.name)[0], name: a.name, plays: totalOf(a), last: lastWeekOf(a) }))
    .filter((a) => a.key && a.plays >= minPlays && a.last && a.last < cut)
    .sort((a, b) => b.plays - a.plays).slice(0, limit);
}

function upcomingRows(names, ctx, catalogue, today, limit = DISCOVER.upcoming) {
  if (!names.length) return [];
  const nights = upcomingForMany(names, { planned: ctx.planned(), catalogue, today });
  const rows = [];
  for (const name of names) {
    const up = nights.get(name);
    if (up[0]) rows.push({ name, u: up[0], more: up.length - 1 });
  }
  return rows.sort((a, b) => a.u.date.localeCompare(b.u.date)).slice(0, limit);
}

function upcomingList(rows) {
  return `<ul class="ink-upcoming">${rows.map(({ name, u, more }) => {
    const d = shortDate(u.date);
    const where = u.isFestival && u.festivalName ? `${u.festivalName}, ${u.city}` : `${u.venue}, ${u.city}`;
    const inner = `<span class="ink-upcoming__date"><b>${d.day}</b> ${d.month} ${d.year}</span><span class="ink-upcoming__where">${esc(name)}<em>${esc(where)}${more > 0 ? ` · ${more} more` : ""}</em></span>`;
    return u.kind === "planned" ? `<li><a class="ink-upcoming__row" href="#/night/${encodeURIComponent(u.id)}" data-night="${esc(u.id)}">${inner}${icon("chevron")}</a></li>`
      : `<li><a class="ink-upcoming__row" href="${esc(u.ticketUrl || u.url)}" target="_blank" rel="noopener noreferrer">${inner}${icon("arrow")}</a></li>`;
  }).join("")}</ul>`;
}

const door = (r, why) => `<li class="ink-hole__row"><a class="ink-related__door" ${routeAttrs("discover", r.key)}><span class="ink-related__name">${esc(r.name)}</span><span class="ink-related__why">${esc(why)}</span>${icon("arrow")}</a>
  <a class="ink-hole__artist" href="#/artist/${encodeURIComponent(r.key)}" data-artist="${esc(r.key)}" aria-label="${esc(r.name)}: artist page">${icon("people")}</a></li>`;

const closeWhy = (r) => `Related to ${r.via.slice(0, 2).join(" and ")}${r.via.length > 2 ? ` and ${r.via.length - 2} more` : ""} · ${r.plays ? `you've played them ${plural(r.plays, "time")}` : "not in your listening yet"}`;
const sectionOf = (doc) => (title, idh, inner, legend = "") => finishPage(node(doc, `<div><section class="ink-section" aria-labelledby="${idh}">${sectionLabel(title, idh)}${inner}${legend ? `<p class="ink-legend">${legend}</p>` : ""}</section></div>`), { sectionsToo: false }).firstElementChild;

/** Self › Discover: music close to what you play, and what you used to play. */
export function renderMusicDiscover(host, ctx) {
  const doc = host.ownerDocument;
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const section = sectionOf(doc);
  const view = node(doc, `<div class="ink-strata ink-discover ink-discover--music"></div>`);
  wireDoors(view, ctx.openRoute);
  if (!ts) {
    view.append(node(doc, `<p class="ix-faint ink-note ink-section" role="status">${esc(listeningNote(listening.state))}</p>`));
    host.replaceChildren(view);
    return;
  }
  const status = node(doc, `<p class="ix-faint ink-note ink-section" role="status">Reading related artists…</p>`);
  view.append(status);
  const lap = lapsed(ts, ctx.today());
  if (lap.length) view.append(section("Back in your record", "ink-lap-h",
    `<ul class="ink-related">${lap.map((a) => `<li><a class="ink-related__door" href="#/artist/${encodeURIComponent(a.key)}" data-artist="${esc(a.key)}"><span class="ink-related__name">${esc(a.name)}</span><span class="ink-related__why">${plural(a.plays, "play")} · last played ${esc(a.last.slice(0, 4))}</span>${icon("arrow")}</a></li>`).join("")}</ul>`,
    `Artists you played at least ${DISCOVER.lapsedMinPlays} times and not in the last ${DISCOVER.lapsedYears} years.`));
  host.replaceChildren(view);
  ctx.similarity().catch(() => null).then((entries) => {
    if (!view.isConnected) return;
    status.remove();
    const close = Array.isArray(entries) ? closeToYou(ts, entries) : [];
    view.prepend(close.length
      ? section("Close to what you play", "ink-close-h", `<ul class="ink-related ink-hole">${close.map((r) => door(r, closeWhy(r))).join("")}</ul>`,
        `Related artists (ListenBrainz or Deezer, from the cache in your vault) of your ${DISCOVER.seeds} most played artists, that you've played fewer than ${DISCOVER.fewPlays} times. Each name opens a hop down the rabbit hole; the figure opens the artist.`)
      : section("Close to what you play", "ink-close-h", `<p class="ix-faint">No related artists are cached in your vault yet for your most played artists.</p>`));
  });
}

/** Live › Discover: concerts. Unfinished business, then the coming nights. */
export function renderConcertDiscover(host, ctx) {
  const doc = host.ownerDocument;
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const today = ctx.today();
  const section = sectionOf(doc);
  const view = node(doc, `<div class="ink-strata ink-discover ink-discover--live"><div class="ink-island-host"></div></div>`);
  wireDoors(view, ctx.openRoute);
  const status = node(doc, `<p class="ix-faint ink-note ink-section" role="status">Reading the concert listings…</p>`);
  view.append(status);
  host.replaceChildren(view);
  if (ts) mountUnfinished(view.querySelector(".ink-island-host"), ctx, { open: ctx.openRoute });
  else view.querySelector(".ink-island-host").replaceWith(node(doc, `<p class="ix-faint ink-note ink-section">${esc(listeningNote(listening.state))} Unfinished business appears then.</p>`));
  Promise.all([ts ? ctx.similarity().catch(() => null) : null, ctx.catalogue().catch(() => null)]).then(([entries, cat]) => {
    if (!view.isConnected) return;
    status.remove();
    const close = ts && Array.isArray(entries) ? closeToYou(ts, entries) : [];
    const names = [...close.map((r) => r.name), ...ctx.archive().flatMap((c) => ctx.seenOf(c) || [])];
    const uniq = [...new Map(names.map((n) => [artistKeys(n)[0], n])).values()].filter(Boolean);
    const seen = [...seenKeys(ctx.archive(), ctx.seenOf)];
    const rows = upcomingRows(uniq, ctx, cat || { events: [] }, today);
    view.append(section("Coming nights", "ink-up-h", rows.length ? upcomingList(rows) : `<p class="ix-faint">No coming nights found for these artists in your list or the concert listings.</p>`,
      `For the artists close to what you play${ts ? "" : " (when your listening can be read)"} and the ${seen.length ? plural(seen.length, "artist") : "artists"} you've seen live: your planned nights first, then the public concert listings Live already uses.`));
  });
}

/** #/discover/<key>: one hop down the rabbit hole. */
export function renderDiscoverPage(id, ctx, nav) {
  const doc = document;
  if (id === "me") return null;   // Self › Discover (app.js redirects the old address)
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const today = ctx.today();
  const resolved = resolveArtist(id);
  if (!resolved) return null;
  const name = (ts ? seriesFor(ts, resolved.key)?.name : null) || ctx.archive().flatMap((c) => ctx.seenOf(c) || []).find((n) => artistKeys(n).includes(resolved.key)) || id;
  const plays = ts ? totalOf(seriesFor(ts, resolved.key)) : null;

  const page = node(doc, `<article class="ink-page ink-story-page ink-discover">${pageBar("Discover")}
    <header class="ix-plate ink-discover__plate">
      ${landscapeArt(false)}
      <span class="ix-kicker">The rabbit hole</span>
      <h1 class="ix-title" id="ink-disc-title" tabindex="-1" data-ink-focus>${esc(name)}</h1>
      <p class="ix-subtitle">${plays === null ? "Related artists, one door at a time" : plays ? `You've played them ${plural(plays, "time")}` : "Not in your listening yet"}</p>
      <div class="ink-row"><a class="ink-door" href="#/artist/${encodeURIComponent(resolved.key)}" data-artist="${esc(resolved.key)}">Artist page ${icon("arrow")}</a></div>
    </header>
    <div class="ink-discover__body"></div>
  </article>`);
  wireBar(page, nav);
  wireDoors(page, nav.open);
  const body = page.querySelector(".ink-discover__body");
  let alive = true;
  const section = sectionOf(doc);
  const status = node(doc, `<p class="ix-faint ink-note ink-section" role="status">${ts ? "Reading related artists…" : esc(listeningNote(listening.state))}</p>`);
  body.append(status);
  const catalogue = ctx.catalogue().catch(() => null);
  const similarity = ts ? ctx.similarity().catch(() => null) : Promise.resolve(null);
  Promise.all([similarity, catalogue]).then(([entries, cat]) => {
    if (!alive) return;
    status.remove();
    const rel = ts && Array.isArray(entries) ? relatedFor(name, entries, ts, { limit: DISCOVER.rows }) : [];
    if (rel.length) {
      body.append(section("Related", "ink-rel-h", `<ul class="ink-related ink-hole">${rel.map((r) => door(r, r.reason)).join("")}</ul>`,
        "Each door goes one hop further; Back climbs up again."));
      const rows = upcomingRows([name, ...rel.map((r) => r.name)], ctx, cat || { events: [] }, today);
      if (rows.length) body.append(section("Coming nights", "ink-up-h", upcomingList(rows), "Your planned nights first, then the public concert listings."));
    } else if (ts) {
      body.append(section("Related", "ink-rel-h", `<p class="ix-faint">No related artists are cached in your vault for ${esc(name)} yet.</p>`));
    }
  });
  return { node: page, title: `${name} · Discover`, dispose() { alive = false; } };
}
