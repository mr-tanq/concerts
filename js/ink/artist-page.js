// artist-page.js — Artist Journey, #/artist/<key> (Master Spec §4.2, §14).
//
// Header (real photo, never recoloured, fading into the engraving; or the
// engraved fallback), first recorded week, total plays, the Strata, Live
// appearances as tickets, the Echo of each night, your tracks, Unfinished
// Business or Upcoming, Related. Each block appears only when its data is
// real; missing listening data says why instead of showing zeros.

import { artistKeys, resolveArtist, seriesFor, lookupBy } from "./artist-identity.js";
import { strataModel, renderStrata } from "./strata.js";
import { echoFor, echoSentence, renderEcho, echoTable, echoVisible, echoLabel, ECHO_LEGEND } from "./echo.js";
import { upcomingFor } from "./unfinished.js";
import { relatedFor } from "./related.js";
import { esc, node, icon, sectionLabel, landscapeArt, headerKind, headerArt, pageBar, wireBar, wireDoors, routeAttrs, nightTicket,
  dayMonthYear, monthYear, plural, listeningNote, shortDate } from "./ui.js";

const SOURCE_LABEL = { lastfm_export: "Last.fm import", spotify_extended: "Spotify history", companion: "Android Companion", manual: "manual entry" };

/** The artist's display name: the Archive's spelling first, then the vault's, then the address. */
function displayName(keys, ctx, entry) {
  for (const c of ctx.archive()) {
    for (const n of [c.artist, ...(c.supportingArtists || []), ...(c.lineup || [])]) {
      if (typeof n === "string" && artistKeys(n).some((k) => keys.includes(k))) return n;
    }
  }
  return entry?.name || null;
}

export function artistNights(ctx, keys) {
  const today = ctx.today();
  const nights = ctx.archive().filter((c) => (ctx.seenOf(c) || []).some((n) => artistKeys(n).some((k) => keys.includes(k))));
  return nights.filter((c) => c.date <= today).sort((a, b) => (a.date < b.date ? -1 : 1));
}

function roleIn(c, keys) {
  if (!c.isFestival && artistKeys(c.artist).some((k) => keys.includes(k))) return "headliner";
  if ((c.supportingArtists || []).some((n) => artistKeys(n).some((k) => keys.includes(k)))) return "support";
  return c.isFestival ? "festival" : "headliner";
}

export function renderArtistPage(id, ctx, nav) {
  const doc = document;
  const resolved = resolveArtist(id);
  if (!resolved) return null;
  const { keys } = resolved;
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const identity = listening.state === "ready" ? listening.identity : null;
  const entry = ts ? seriesFor(ts, keys[0]) : null;
  const name = displayName(keys, ctx, entry) || id;
  const nights = artistNights(ctx, keys);
  const today = ctx.today();
  const photo = [name, ...keys].map((k) => ctx.artistPhoto(k)).find(Boolean) || null;
  const origin = lookupBy(ctx.origins(), name);

  const page = node(doc, `<article class="ink-page ink-artist" aria-labelledby="ink-artist-name">
    ${pageBar("Artist")}
    <header class="ink-artist__head${photo ? " has-photo" : ""}">
      ${photo ? `<div class="ink-artist__photo"><img alt="" decoding="async" fetchpriority="high"></div>`
        : `<div class="ix-art ix-art--header ink-artist__art" aria-hidden="true">${headerArt(headerKind(resolved.key))}</div>`}
      <div class="ink-artist__caption">
        <span class="ix-kicker">${origin?.countryName ? esc(origin.countryName) : "Artist"}</span>
        <h1 class="ix-name ink-artist__name" id="ink-artist-name" tabindex="-1" data-ink-focus>${esc(name)}</h1>
      </div>
    </header>
    <section class="ink-facts" aria-label="At a glance"></section>
    <div class="ink-artist__body"></div>
  </article>`);
  wireBar(page, nav);
  if (photo) {
    const img = page.querySelector(".ink-artist__photo img");
    img.src = photo;
    img.addEventListener("error", () => {
      const head = page.querySelector(".ink-artist__head");
      head.classList.remove("has-photo");
      img.parentElement.replaceWith(node(doc, `<div class="ix-art ix-art--header ink-artist__art" aria-hidden="true">${headerArt(headerKind(resolved.key))}</div>`));
    }, { once: true });
  }

  // ---- facts
  const facts = page.querySelector(".ink-facts");
  const factRows = [];
  if (entry) {
    const total = Object.values(entry.weeks).reduce((s, n) => s + (Number(n) || 0), 0);
    const first = Object.keys(entry.weeks).filter((w) => entry.weeks[w] > 0).sort()[0];
    factRows.push(`<div class="ink-fact"><dt>Plays recorded</dt><dd>${total.toLocaleString("en-GB")}</dd></div>`);
    if (first) {
      const sources = (entry.firstSources || []).map((s) => SOURCE_LABEL[s] || s);
      factRows.push(`<div class="ink-fact"><dt>First recorded week</dt><dd>${monthYear(first)}
        <details class="ink-details"><summary>Details</summary><p>The week of ${dayMonthYear(first)} is the first week with a play of ${esc(name)} in your listening history. It is a week, not a date.${sources.length ? ` Source: ${esc(sources.join(" and "))}.` : ""}</p></details></dd></div>`);
    }
  }
  // The sheet's counts (Self's reading): all plays when the vault has no
  // series for them, and the past month, which the vault view does not give.
  const portrait = ctx.portrait?.(name) || null;
  const count = (c) => `${c.complete ? "" : "At least "}${c.count.toLocaleString("en-GB")}`;
  if (!entry && portrait?.overall?.count != null) factRows.push(`<div class="ink-fact"><dt>Plays</dt><dd>${count(portrait.overall)}</dd></div>`);
  if (portrait?.month?.count > 0) factRows.push(`<div class="ink-fact"><dt>Past month</dt><dd>${count(portrait.month)} ${portrait.month.count === 1 ? "play" : "plays"}</dd></div>`);
  factRows.push(`<div class="ink-fact"><dt>Nights</dt><dd>${nights.length ? plural(nights.length, "night") : "Not seen live yet"}</dd></div>`);
  facts.innerHTML = `<dl class="ink-facts__list">${factRows.join("")}</dl>`;
  if (!ts) facts.append(node(doc, `<p class="ix-faint ink-note" role="status">${esc(listeningNote(listening.state))}</p>`));

  const body = page.querySelector(".ink-artist__body");

  // ---- the Strata
  if (entry) {
    const m = strataModel(ts, entry, { nights: nights.map((c) => ({ id: c.id, date: c.date })) });
    if (m) {
      const s = node(doc, `<section class="ink-section" aria-labelledby="ink-strata-h">${sectionLabel("The Strata", "ink-strata-h")}</section>`);
      s.append(renderStrata(doc, m, { name }));
      body.append(s);
    }
  } else if (ts) {
    body.append(node(doc, `<section class="ink-section">${sectionLabel("The Strata")}<p class="ix-faint">No plays of ${esc(name)} in your listening history.</p></section>`));
  }

  // ---- Live appearances
  if (nights.length) {
    const s = node(doc, `<section class="ink-section" aria-labelledby="ink-live-h">${sectionLabel("Live appearances", "ink-live-h")}
      <div class="ix-tickets ink-tickets" role="list"></div></section>`);
    const list = s.querySelector(".ink-tickets");
    nights.forEach((c, i) => {
      const role = roleIn(c, keys);
      const t = node(doc, nightTicket(c, { first: i === 0, label: role === "support" ? "support" : "", lead: "venue" }));
      const li = doc.createElement("div");
      li.setAttribute("role", "listitem");
      li.className = "ink-tickets__item";
      li.append(t);
      list.append(li);
    });
    body.append(s);
  }

  // ---- the Echo of each night
  if (ts && nights.length) {
    const results = nights.map((c) => ({ c, e: echoFor(ts, entry, c.date, { today, role: roleIn(c, keys) }) }));
    const shown = results.filter((r) => echoVisible(r.e));
    const s = node(doc, `<section class="ink-section" aria-labelledby="ink-echo-h">${sectionLabel("The Echo", "ink-echo-h")}</section>`);
    const newest = shown.slice().reverse();
    let earlier = null;
    newest.forEach(({ c, e }, idx) => {
      if (idx === 3) { earlier = node(doc, `<details class="ink-details ink-echo-more"><summary>${plural(newest.length - 3, "earlier night")}</summary></details>`); s.append(earlier); }
      const into = earlier || s;
      const d = shortDate(c.date);
      const item = node(doc, `<div class="ink-echo-item">
        <p class="ink-echo-item__head"><a href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">${esc(c.isFestival && c.festivalName ? c.festivalName : c.venue)}, ${d.day} ${d.month} ${d.year}</a>
        <span class="ix-chip ink-echo-item__cat" aria-label="${e.state === "recorded" ? "Coverage" : "Pattern"}">${esc(echoLabel(e))}${e.provisional ? " · so far" : ""}</span></p>
      </div>`);
      item.append(renderEcho(doc, e, { label: `${name} around ${dayMonthYear(c.date)}` }));
      item.append(node(doc, `<p class="ix-lede ink-echo-item__line">${esc(echoSentence(e))}</p>`));
      const det = node(doc, `<details class="ink-details"><summary>Exact plays per week</summary></details>`);
      det.append(echoTable(doc, e));
      item.append(det);
      into.append(item);
    });
    if (shown.length) s.append(node(doc, `<p class="ink-legend">${esc(ECHO_LEGEND)}</p>`));
    const missing = results.filter((r) => r.e.state !== "ready" && r.e.state !== "recorded");
    if (missing.length) {
      const why = (e) => e.state === "pending" ? "the Echo appears two weeks after the night"
        : e.reason === "source_boundary" ? "no single source has confirmed coverage of both windows"
        : "some weeks around it have no confirmed data";
      s.append(node(doc, `<details class="ink-details"><summary>${plural(missing.length, "night")} without an Echo</summary><ul class="ink-plain-list">${missing.map(({ c, e }) => `<li>${esc(dayMonthYear(c.date))}: ${esc(why(e))}.</li>`).join("")}</ul></details>`));
    }
    if (shown.length || missing.length) body.append(s);
  }

  // ---- your tracks
  // (Self's own reading when the vault view has none, as the sheet did.)
  const vaultTracks = identity?.topTracksByArtist ? keys.flatMap((k) => identity.topTracksByArtist[k] || []) : [];
  const tracks = vaultTracks.length ? vaultTracks : portrait?.tracks || [];
  if (tracks.length) {
    const truncated = (vaultTracks.length ? identity.meta?.artistTracksComplete !== true : portrait?.truncated) || tracks.length >= 8;
    const s = node(doc, `<section class="ink-section" aria-labelledby="ink-tracks-h">${sectionLabel("Your tracks", "ink-tracks-h")}
      <ol class="ink-tracks"></ol>
      <p class="ink-legend">${truncated ? "A shortened list: other tracks may have plays too." : "Every track of theirs in your top tracks."} Tap a track to play it; the arrow opens its journey.</p></section>`);
    const ol = s.querySelector(".ink-tracks");
    for (const t of tracks.slice(0, 8)) {
      const li = node(doc, `<li class="ink-track"><span class="ink-track__name">${esc(t.name)}</span><span class="ink-track__plays">${plural(t.playcount, "play")}</span><a class="ink-track__go" ${routeAttrs("track", `${name}|${t.name}`)} aria-label="${esc(t.name)}: track journey">${icon("chevron")}</a></li>`);
      ctx.playable(li.querySelector(".ink-track__name"), t.name, name);
      ol.append(li);
    }
    body.append(s);
  }

  // ---- Unfinished Business / Upcoming (the catalogue loads on demand)
  const upcomingHost = node(doc, `<section class="ink-section" aria-labelledby="ink-next-h" data-nofold hidden></section>`);
  body.append(upcomingHost);
  const drawUpcoming = (catalogue) => {
    const up = upcomingFor(name, { planned: ctx.planned(), catalogue, today });
    if (!up.length && nights.length) { upcomingHost.hidden = true; return; }
    upcomingHost.hidden = false;
    upcomingHost.innerHTML = `${sectionLabel(nights.length ? "Upcoming" : "Unfinished business", "ink-next-h")}
      ${nights.length ? "" : `<p class="ix-lede">Not seen live yet.</p>`}
      ${up.length ? `<ul class="ink-upcoming">${up.slice(0, 6).map(upcomingRow).join("")}</ul>`
        : `<p class="ix-faint">${catalogue ? "No coming nights found in the concert listings." : "Looking for coming nights…"}</p>`}`;
  };
  drawUpcoming(null);
  let alive = true;
  ctx.catalogue().then((cat) => { if (alive) drawUpcoming(cat || { events: [] }); }).catch(() => { if (alive) drawUpcoming({ events: [] }); });

  // ---- Related (similarity cache, read only when signed in)
  const relatedHost = node(doc, `<section class="ink-section" aria-labelledby="ink-rel-h" data-nofold hidden></section>`);
  body.append(relatedHost);
  if (ts) {
    ctx.similarity().then((entries) => {
      if (!alive || !Array.isArray(entries)) return;
      const rel = relatedFor(name, entries, ts, { limit: 3 });
      if (!rel.length) return;
      relatedHost.hidden = false;
      relatedHost.innerHTML = `${sectionLabel("Follow the thread", "ink-rel-h")}<ul class="ink-related">${rel.map((r) => `<li><a class="ink-related__door" href="#/artist/${encodeURIComponent(r.key)}" data-artist="${esc(r.key)}"><span class="ink-related__name">${esc(r.name)}</span><span class="ink-related__why">${esc(r.reason)}</span>${icon("arrow")}</a></li>`).join("")}
        <li><a class="ink-related__door" ${routeAttrs("discover", resolved.key)}><span class="ink-related__name">Down the rabbit hole</span><span class="ink-related__why">Hop from ${esc(name)} to related artists, one door at a time</span>${icon("arrow")}</a></li></ul>`;
    }).catch(() => {});
  }

  // Doors inside the page open entity pages through the router.
  wireDoors(page, nav.open);

  return { node: page, title: name, fold: { closed: ["The Echo"] }, dispose() { alive = false; } };
}

function upcomingRow(u) {
  const d = shortDate(u.date);
  const where = u.isFestival && u.festivalName ? `${u.festivalName}, ${u.city}` : `${u.venue}, ${u.city}`;
  const tag = u.kind === "planned" ? (u.ticketBought ? "You have a ticket" : "On your list") : (u.headliner ? "" : "On the bill");
  const inner = `<span class="ink-upcoming__date"><b>${d.day}</b> ${d.month} ${d.year}</span><span class="ink-upcoming__where">${esc(where)}${tag ? `<em>${esc(tag)}</em>` : ""}</span>`;
  if (u.kind === "planned") return `<li><a class="ink-upcoming__row" href="#/night/${encodeURIComponent(u.id)}" data-night="${esc(u.id)}">${inner}${icon("chevron")}</a></li>`;
  return `<li><a class="ink-upcoming__row" href="${esc(u.ticketUrl || u.url)}" target="_blank" rel="noopener noreferrer">${inner}${icon("arrow")}</a></li>`;
}
