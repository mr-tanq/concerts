// wrapped.js — LDE.7 Listening Mirror Wrapped: the Self entry (a year
// selector) and a full-screen story player over the owner's private
// yearly Wrapped documents (LDE.5).
//
// Privacy and consistency, all deliberate:
//   * reads only through the injected owner client (client.wrapped,
//     client.coverage); names no RPC and makes no request of its own;
//   * owner session only; any session change closes the player and drops
//     everything read (memory only: nothing is stored, cached on disk or put
//     in the URL; the history entry it pushes to make "back" close the
//     player carries no data);
//   * one projection: the year list, the coverage and every year's document
//     are read from the same projection (build, run and hash). If the
//     statistics change meanwhile, it starts again from the new projection
//     instead of mixing two;
//   * artwork: only raster images bundled with this site under assets/;
//     everything else is a private, generated stencil (shapes, halftone and
//     initials derived from the name). No image is ever requested from
//     anyone else, and nothing depicts a real person.
//   * catalogue lookups (covers, song facts, artist countries) go through
//     functions the app injects (coverFor, songFor, countryFor); this module
//     makes no request itself. A preview plays only after the owner turns
//     the sound on, and only from Apple's preview host (isPreviewURL).

import { buildWrapped, buildAllTime, buildLive, buildLiveAll, liveMonths, liveKey, withEncore, withTime, mixtapeStory, seasonsStory, loyalStory, ageStory, homeStory, yearCoverage, yearChips, companionOnlyVault, stencil, fmt, localDate, SOURCE_NAME, BRAND, TAGLINE } from "./wrapped-model.js";


const ERROR_TEXT = {
  signed_out: "Sign in to your vault in Settings to see your Year in Record.",
  projection_not_ready: "Your Year in Record appears once your statistics have been computed for the first time.",
  no_active_build: "Your Year in Record appears once your statistics have been computed for the first time.",
  superseded: "Your session changed. Try again.",
  unauthorized: "Your session expired. Sign in again in Settings.",
  not_owner: "This account is not the vault owner.",
  network: "No connection. Try again when you're online.",
  timeout: "No answer in time. Try again.",
};
const errorText = (code) => ERROR_TEXT[code] || "Your Year in Record couldn't be opened. Try again.";

/** Only raster images bundled with this installation under assets/. */
export function isBundledImage(url, base) {
  if (typeof url !== "string" || !url || !base || url.length > 2048 || /^[\s\\/]*[\\/]{2}/.test(url)) return false;
  try {
    const assets = new URL("assets/", base);
    const u = new URL(url, base);
    return u.origin === assets.origin && /^https?:$/.test(u.protocol)
      && !u.username && !u.password && !u.search && !u.hash
      && u.pathname.startsWith(assets.pathname)
      && /^[a-z0-9_/-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(u.pathname.slice(assets.pathname.length));
  } catch { return false; }
}

let stencilSeq = 0;

/** The stencil portrait of a name as inline SVG (numbers only; the text is escaped). */
export function stencilSVG(esc, name, { hero = false } = {}) {
  const st = stencil(name);
  const id = `wr-cut-${++stencilSeq}`;
  const shape = (x) => {
    const s = x.s, k = s / 2;
    switch (x.kind) {
      case "circle": return `<circle r="${k}"/>`;
      case "ring": return `<path fill-rule="evenodd" d="M${-k} 0a${k} ${k} 0 1 0 ${s} 0a${k} ${k} 0 1 0 ${-s} 0ZM${-k * 0.55} 0a${k * 0.55} ${k * 0.55} 0 1 0 ${s * 0.55} 0a${k * 0.55} ${k * 0.55} 0 1 0 ${-s * 0.55} 0Z"/>`;
      case "triangle": return `<path d="M0 ${-k}L${k} ${k * 0.8}H${-k}Z"/>`;
      case "bar": return `<rect x="${-k}" y="${-s * 0.16}" width="${s}" height="${s * 0.32}"/>`;
      case "chevron": return `<path d="M${-k} ${-k * 0.3}L0 ${k * 0.5}L${k} ${-k * 0.3}V${k * 0.15}L0 ${k * 0.95}L${-k} ${k * 0.15}Z"/>`;
      default: return `<path d="M${-k} 0a${k} ${k} 0 0 1 ${s} 0Z"/>`;
    }
  };
  const t = (n) => Math.round(n * 10) / 10;
  return `<svg class="wr-stencil${hero ? " is-hero" : ""}" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
    <g class="wr-st-dots">${st.dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="${d.r}"/>`).join("")}</g>
    <mask id="${id}"><rect x="-10" y="-10" width="120" height="120" fill="#fff"/>${st.shapes.map((x) => `<rect x="${t(-x.s * 0.7)}" y="-1.2" width="${t(x.s * 1.4)}" height="2.4" fill="#000" transform="translate(${x.x} ${x.y}) rotate(${x.bridge})"/>`).join("")}</mask>
    <g class="wr-st-shapes" mask="url(#${id})">${st.shapes.map((x) => `<g transform="translate(${x.x} ${x.y}) rotate(${x.rot})">${shape(x)}</g>`).join("")}</g>
    <text class="wr-st-tag" x="${st.tag.x}" y="${st.tag.y}">${esc(st.initials)}</text>
  </svg>`;
}

/** Artwork for a name: a bundled image, or the generated stencil. Always safe HTML. */
export function artHTML(esc, { name, url, base, size = "m", hero = false, cover = null }) {
  if (isBundledImage(url, base)) {
    return `<span class="wr-art wr-art-${size}${cover ? " is-cover" : ""}"><img src="${esc(new URL(url, base).href)}" alt="" loading="lazy" decoding="async"></span>`;
  }
  // No image of our own: the stencil, marked so a cover can replace it once one has loaded.
  const ask = cover?.artist && (cover.album || cover.track)
    ? ` data-cover-artist="${esc(cover.artist)}"${cover.album ? ` data-cover-album="${esc(cover.album)}"` : ` data-cover-track="${esc(cover.track)}"`}` : "";
  return `<span class="wr-art wr-art-${size} is-stencil" aria-hidden="true"${ask}>${stencilSVG(esc, name, { hero })}</span>`;
}

/**
 * Cover images from a public catalogue (looked up by the app, see
 * js/artwork-lookup.js): https only, from the catalogues' own image hosts.
 */
export function isCoverURL(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && !u.username && !u.password && !u.port
      && (/^is\d{1,2}-ssl\.mzstatic\.com$/.test(u.hostname) || u.hostname === "coverartarchive.org");
  } catch { return false; }
}

/** A song preview the player may play: https on Apple's preview host only, no credentials or port. */
export function isPreviewURL(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && u.hostname === "audio-ssl.itunes.apple.com" && !u.username && !u.password && !u.port;
  } catch { return false; }
}

/** The song a story can sound like: the one it is about, if any. */
export function soundOf(s) {
  if (!s) return null;
  if (s.sound?.artist && s.sound?.track) return { artist: s.sound.artist, track: s.sound.track };
  if (s.id === "repeat" && s.track?.name) return { artist: s.track.artist || "", track: s.track.name };
  if ((s.id === "top-tracks" || s.id === "all-tracks") && s.items?.[0]?.name) return { artist: s.items[0].artist || "", track: s.items[0].name };
  if ((s.id === "live-waited" || s.id === "live-first") && s.song) return { artist: s.artist || "", track: s.song };
  return null;
}

const MONTH_LETTERS = "JFMAMJJASOND";
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_ABBR = MONTH_NAMES.map((m) => m.slice(0, 3));

/** The month ruler: the signature mark. Solid = on record, hatched = a gap, dotted = not on record, faint = still to come. */
function monthRuler(esc, months, { labels = true } = {}) {
  const title = { recorded: "on record", gap: "no plays on record", none: "not on record", future: "still to come" };
  return `<div class="wr-ruler" role="img" aria-label="${esc(months.map((m, i) => `${MONTH_NAMES[i]}: ${title[m]}`).join(", "))}">${
    months.map((m, i) => `<span class="wr-tick is-${m}" style="--i:${i}"><i></i>${labels ? `<b>${MONTH_LETTERS[i]}</b>` : ""}</span>`).join("")}</div>`;
}

/** One mark per day with music, in groups of five (the fifth crosses the four). */
function tally(days) {
  const n = Math.max(0, Math.min(366, Math.floor(days)));
  const groups = [];
  for (let g = 0; g * 5 < n; g++) {
    const k = Math.min(5, n - g * 5);
    groups.push(`<span class="wr-tally-g${k === 5 ? " is-closed" : ""}" style="--i:${g}">${"<i></i>".repeat(Math.min(4, k))}</span>`);
  }
  return `<div class="wr-tally" aria-hidden="true">${groups.join("")}</div>`;
}

/** The markup of one story. Pure (tested); every text goes through `esc`. */
/**
 * Wall pieces: stencil illustrations made for the deck (owner's choice,
 * December 2026; generated with ChatGPT, no real person, no copy of any
 * artwork), bundled under assets/wrapped/stencils/. CSS places each one
 * behind the story's text; nothing is requested from anyone else.
 */
const MURAL = new Set(["intro", "all-intro", "time", "repeat", "top-artists", "mixtape", "loyal", "all-loyal", "age",
  "home-world", "all-home-world", "live", "all-live", "live-route", "outro", "all-outro"]);

export function storyHTML(s, opts) {
  const body = storyBody(s, opts);
  return body && MURAL.has(s.id) ? `<div class="wr-mural" aria-hidden="true"></div>${body}` : body;
}

function storyBody(s, { esc, artworkFor = () => ({}), base = null }) {
  const art = (name, { artist = null, album = null, track = null, size, hero = false } = {}) => {
    const urls = (() => { try { return artworkFor({ artist: artist || name, album }) || {}; } catch { return {}; } })();
    const cover = album || track ? { artist: artist || "", album, track } : null;
    return artHTML(esc, { name, url: album ? urls.album : track ? null : urls.artist, base, size, hero, cover });
  };
  const note = (t, d = 6) => (t ? `<p class="wr-note" data-d="${d}">${esc(t)}</p>` : "");
  const y = esc(String(s.year));
  switch (s.id) {
    case "intro": return `
      <div class="wr-intro">
        <p class="wr-kicker" data-d="1">${esc(s.framing.kicker)}</p>
        <div class="wr-wall-year" data-d="2" aria-hidden="true"><span>${esc(String(s.year).slice(0, 2))}</span><span>${esc(String(s.year).slice(2))}</span></div>
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.framing.title)}</h2>
        ${s.framing.subtitle ? `<p class="wr-sub" data-d="4">${esc(s.framing.subtitle)}</p>` : ""}
        <div data-d="5">${monthRuler(esc, s.months)}</div>
      </div>`;
    case "rhythm": {
      const ticks = Array.from({ length: 24 }, (_, h) => `<i class="${h === s.hour ? "is-peak" : h % 6 === 0 ? "is-quarter" : ""}" style="--h:${h}"></i>`).join("");
      return `
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">Your rhythm</p>
        ${s.hour != null ? `<div class="wr-dial" data-d="2" style="--h:${s.hour}" aria-hidden="true">${ticks}
          <b class="wr-dial-n" style="--q:0">00</b><b class="wr-dial-n" style="--q:1">06</b><b class="wr-dial-n" style="--q:2">12</b><b class="wr-dial-n" style="--q:3">18</b>
          <span class="wr-hand"></span></div>` : ""}
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        ${s.line ? `<p class="wr-line" data-d="4">${esc(s.line)}</p>` : ""}
        ${s.plate.length ? `<p class="wr-plate" data-d="5"><span>Open</span>${s.plate.map((t) => `<span>${esc(t)}</span>`).join("")}</p>` : ""}
      </div>`;
    }
    case "plays": return `
      <div class="wr-top-field" data-d="1">${tally(s.activeDays)}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">Days with music${esc(s.scope)}</p>
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        ${s.daysOf ? `<div class="wr-ratio" data-d="4" style="--p:${Math.round((s.activeDays / s.daysOf) * 1000) / 10}%"><span></span><b>${esc(fmt(s.activeDays))} of ${esc(fmt(s.daysOf))} days</b></div>` : ""}
        <p class="wr-facts" data-d="5">${s.facts.map((f) => `<span>${esc(f)}</span>`).join("")}</p>
        ${note(s.note)}
      </div>`;
    case "time": return `
      <div class="wr-center">
        <p class="wr-lead" data-d="1">${esc(s.lead)}</p>
        <p class="wr-mega" data-d="2"><span data-count="${Number(s.value) || 0}">${esc(fmt(s.value))}</span></p>
        <p class="wr-unit" data-d="3">${esc(s.unit)}</p>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${s.measuredShare < 1 ? `<div class="wr-tape" data-d="5" style="--p:${Math.round(s.measuredShare * 1000) / 10}%" aria-hidden="true"><span></span><em>no duration on record</em></div>` : ""}
        ${note(s.note)}
      </div>`;
    case "discoveries": return `
      <div class="wr-center">
        <p class="wr-sign" data-d="1">Fresh ink</p>
        <p class="wr-mega" data-d="2"><span data-count="${s.count}">${esc(fmt(s.count))}</span></p>
        <h2 class="wr-title wr-italic wr-title-s" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${s.items.length ? `<ul class="wr-fresh">${s.items.map((x, i) => `<li data-d="${Math.min(7, i + 5)}">${art(x.name, { size: "xs" })}<span>${esc(x.name)}</span></li>`).join("")}</ul>` : ""}
        ${note(s.note, 7)}
      </div>`;
    case "first-year": return `
      <div class="wr-center">
        <p class="wr-sign" data-d="1">First print</p>
        <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-facts wr-facts-c" data-d="3"><span>${esc(fmt(s.artists))} artists</span><span>${esc(fmt(s.tracks))} songs</span></p>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
      </div>`;
    case "top-albums": {
      const [first, ...rest] = s.items;
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-pasteups">
        <figure class="wr-paste is-main is-torn-${first.rank % 4}" data-d="2">${art(first.name, { artist: first.artist, album: first.name, size: "cover" })}
          <figcaption><span class="wr-rank">01</span><b>${esc(first.name)}</b><small>${esc(first.artist || "")} · ${esc(fmt(first.plays))} plays</small></figcaption></figure>
        ${rest.map((x, i) => `<figure class="wr-paste is-torn-${(x.rank + i) % 4}" data-d="${i + 3}">${art(x.name, { artist: x.artist, album: x.name, size: "tile" })}
          <figcaption><span class="wr-rank">0${x.rank}</span><b>${esc(x.name)}</b><small>${esc(x.artist || "")}</small></figcaption></figure>`).join("")}
      </div>`;
    }
    case "top-tracks": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-setlist" data-d="2">
        <p class="wr-setlist-head"><span>Setlist</span><span>${y}</span></p>
        <ol>${s.items.map((x, i) => `
          <li data-d="${i + 3}"><span class="wr-rank">${x.rank}</span>${art(x.name, { artist: x.artist, track: x.name, size: "xs" })}<span class="wr-who"><b>${esc(x.name)}</b><small>${esc(x.artist || "")}</small></span><em>${esc(fmt(x.plays))}</em></li>`).join("")}</ol>
      </div>`;
    case "repeat": return `
      <div class="wr-echo" aria-hidden="true">${Array.from({ length: 6 }, (_, i) => `<span style="--i:${i}">${esc(s.track.name)}</span>`).join("")}</div>
      <div class="wr-bottom">
        <div class="wr-repeat-cover" data-d="1">${art(s.track.name, { artist: s.track.artist, track: s.track.name, size: "l" })}</div>
        <p class="wr-kicker" data-d="1">On repeat</p>
        <h2 class="wr-title wr-italic wr-title-s" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="3">${esc(s.track.name)}</p>
        <p class="wr-facts" data-d="4"><span>${esc(s.track.artist || "")}</span><span>${esc(s.line)}</span></p>
      </div>`;
    case "my-creations": return `
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">My Creations</p>
        <p class="wr-mega" data-d="2"><span data-count="${Number(s.plays) || 0}">${esc(fmt(s.plays))}</span></p>
        <p class="wr-unit" data-d="3">plays of your own music</p>
        <p class="wr-line" data-d="4">Included in your listening totals, separate from your top artists.</p>
      </div>`;
    case "top-artists": {
      const rest = s.items.slice(1).reverse();
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <p class="wr-line wr-aside" data-d="1">${esc(s.line)}</p>
      <ol class="wr-credits">${rest.map((x, i) => `
        <li data-d="${i + 2}"><span class="wr-rank">0${x.rank}</span>${art(x.name, { size: "s" })}<span class="wr-who"><b>${esc(x.name)}</b></span><em>${esc(fmt(x.plays))}</em></li>`).join("")}
        <li class="is-next" data-d="${rest.length + 2}"><span class="wr-rank">01</span><span class="wr-art wr-art-s is-veiled" aria-hidden="true"></span><span class="wr-who"><b>Next.</b></span><em></em></li>
      </ol>`;
    }
    case "top-artist": return `
      <div class="wr-hero-art" data-d="1">${art(s.artist.name, { size: "xl", hero: true })}
        <p class="wr-plaque" aria-hidden="true"><span>Played</span><b>${esc(fmt(s.artist.plays))}</b><span>times</span></p></div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">Number one</p>
        <h2 class="wr-name" data-d="3">${esc(s.artist.name)}</h2>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${s.share ? `<div class="wr-ratio is-spray" data-d="5" style="--p:${Math.min(100, s.share)}%"><span></span><b>${esc(String(s.share))}% of ${s.scope === "this year" ? "all your plays this year" : "your plays on record"}</b></div>` : ""}
      </div>`;
    case "constant": return `
      <div class="wr-hero-art is-small" data-d="1">${art(s.artist.name, { size: "l" })}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">The constant</p>
        <h2 class="wr-title wr-italic wr-title-s" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="4">${esc(s.artist.name)}</p>
        <div class="wr-ratio" data-d="5" style="--p:${Math.round((s.artist.activeDays / Math.max(1, s.activeDays)) * 1000) / 10}%"><span></span><b>${esc(s.line)}</b></div>
      </div>`;
    case "moments": return `
      <ol class="wr-calendar" data-d="1" aria-hidden="true">${s.months.map((m, i) => `<li class="is-${m}${i === s.monthIndex ? " is-top" : ""}" style="--i:${i}">${MONTH_ABBR[i]}</li>`).join("")}</ol>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">${s.monthOnly ? "Your month on record" : "Peak month"}</p>
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
      </div>`;
    case "outro": return `
      ${s.ghost ? `<div class="wr-ghost" aria-hidden="true">${esc(s.ghost)}</div>` : ""}
      <div class="wr-roller" aria-hidden="true"></div>
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">${esc(s.framing.mode === "full" ? BRAND : s.framing.kicker)}</p>
        <h2 class="wr-title wr-title-xl wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="3">${esc(s.line)}</p>
        <div class="wr-outro-actions" data-d="4">
          <button type="button" class="wr-btn" data-wr="notes">Liner notes</button>
          <button type="button" class="wr-btn is-quiet" data-wr="replay">Watch again</button>
        </div>
      </div>`;
    case "method": {
      return `
      <div class="wr-method">
        <p class="wr-kicker" data-d="1">Liner notes · ${y}</p>
        <h2 class="wr-title wr-title-s wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-stamp" aria-hidden="true">Nothing guessed</p>
        <div data-d="3">${monthRuler(esc, s.months)}</div>
        <ul class="wr-sources" data-d="4">${s.sources.map((x) => `<li><span>${esc(x.name)}</span><i></i><em>${esc(fmt(x.plays))}</em></li>`).join("")}</ul>
        <ol class="wr-lines">${s.lines.map((t, i) => `<li data-d="${Math.min(7, i + 5)}"><span>${String(i + 1).padStart(2, "0")}</span>${esc(t)}</li>`).join("")}</ol>
        <div class="wr-outro-actions is-left">
          <button type="button" class="wr-btn is-quiet" data-wr="replay">Watch again</button>
          <button type="button" class="wr-btn is-quiet" data-wr="close">Close</button>
        </div>
        ${s.years.length > 1 ? `<div class="wr-yearrow"><span>Other years</span>${s.years.filter((v) => v !== s.year).map((v) => `<button type="button" class="wr-yearchip" data-wr="year" data-year="${v}">${v}</button>`).join("")}</div>` : ""}
      </div>`;
    }
    case "all-intro": {
      const max = Math.max(1, ...s.bars.map((b) => b.plays));
      return `
      <div class="wr-intro">
        <p class="wr-kicker" data-d="1">${esc(s.framing.kicker)}</p>
        <div class="wr-all-span" data-d="2" aria-hidden="true"><b>${esc(String(s.count))}</b><span>${s.count === 1 ? "year" : "years"}</span></div>
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.framing.title)}</h2>
        <p class="wr-sub" data-d="4">${esc(s.framing.subtitle)}</p>
        <div class="wr-yearbars" data-d="5" role="img" aria-label="${esc(s.bars.map((b) => `${b.year}: ${fmt(b.plays)} plays${b.partial ? ", partly on record" : ""}`).join("; "))}">${s.bars.map((b, i) =>
          `<span class="${b.partial ? "is-partial" : ""}" style="--h:${Math.max(4, Math.round((b.plays / max) * 100))}%;--i:${i}"><i></i><b>${String(b.year).slice(2)}</b></span>`).join("")}</div>
      </div>`;
    }
    case "all-count": return `
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">The long count</p>
        <p class="wr-mega wr-mega-fit" data-d="2"><span data-count="${s.plays}">${esc(fmt(s.plays))}</span></p>
        <p class="wr-unit" data-d="3">plays on record</p>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${s.hours != null ? `<p class="wr-facts wr-facts-c" data-d="5"><span>${esc(s.hoursLead)} ${esc(fmt(s.hours))} hours</span></p>` : ""}
        ${note(s.note)}
      </div>`;
    case "all-skyline": {
      const max = Math.max(1, ...s.bars.map((b) => b.plays));
      return `
      <p class="wr-kicker wr-head" data-d="1">Year by year</p>
      <div class="wr-skyline" data-d="2" aria-hidden="true">${s.bars.map((b, i) =>
        `<span class="${b.peak ? "is-peak" : ""}${b.partial ? " is-partial" : ""}" style="--h:${Math.max(3, Math.round((b.plays / max) * 100))}%;--i:${i}"><i></i><b>${b.year}</b></span>`).join("")}</div>
      <div class="wr-bottom">
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
      </div>`;
    }
    case "all-ones": return `
      <p class="wr-kicker wr-head" data-d="1">Number ones</p>
      <ol class="wr-ones">${s.items.map((x, i) => `<li data-d="${Math.min(7, i + 2)}" class="${x.name === s.champ ? "is-champ" : ""}"><span>${x.year}</span><b>${esc(x.name)}</b></li>`).join("")}</ol>
      <div class="wr-bottom">
        <h2 class="wr-title wr-italic wr-title-s" data-d="6">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="7">${esc(s.line)}</p>
      </div>`;
    case "all-artists": case "all-tracks": case "all-albums": {
      const [one, ...rest] = s.items;
      const sub = (x) => (x.artist ? `<small>${esc(x.artist)}</small>` : "");
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      ${s.line ? `<p class="wr-line wr-aside" data-d="1">${esc(s.line)}</p>` : ""}
      <div class="wr-poster-one" data-d="2">${art(one.name, { artist: one.artist, album: s.id === "all-albums" ? one.name : null, track: s.id === "all-tracks" ? one.name : null, size: "l", hero: true })}
        <p><span class="wr-rank">01</span><b>${esc(one.name)}</b>${sub(one)}<em>${esc(fmt(one.plays))} plays</em></p></div>
      <ol class="wr-poster-rest">${rest.map((x, i) => `<li data-d="${i + 3}"><span class="wr-rank">0${x.rank}</span><b>${esc(x.name)}</b>${sub(x)}<em>${esc(fmt(x.plays))}</em></li>`).join("")}</ol>`;
    }
    case "all-longest": return `
      <div class="wr-hero-art is-small" data-d="1">${art(s.artist.name, { size: "l" })}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">The long run</p>
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="4">${esc(s.artist.name)}</p>
        <div class="wr-span" data-d="5" aria-hidden="true"><b>${s.from}</b><i></i><b>${s.to}</b></div>
        <p class="wr-line" data-d="6">${esc(s.line)}</p>
      </div>`;
    case "all-outro": return `
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">${esc(BRAND)}</p>
        <h2 class="wr-title wr-title-xl wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-line" data-d="3">${esc(s.line)}</p>
        <div class="wr-outro-actions" data-d="4">
          <button type="button" class="wr-btn" data-wr="notes">Liner notes</button>
          <button type="button" class="wr-btn is-quiet" data-wr="replay">Watch again</button>
        </div>
      </div>`;
    case "all-notes": return `
      <div class="wr-method">
        <p class="wr-kicker" data-d="1">Liner notes · all years</p>
        <h2 class="wr-title wr-title-s wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-stamp" aria-hidden="true">Nothing guessed</p>
        <ul class="wr-sources" data-d="3">${s.sources.map((x) => `<li><span>${esc(x.name)}</span><i></i><em>${esc(x.from ? x.from.slice(0, 7) : "?")} → ${esc(x.to ? x.to.slice(0, 7) : "?")}</em></li>`).join("")}</ul>
        <p class="wr-chips" data-d="4">${s.marks.map((m) => `<span class="${m.partial ? "is-partial" : ""}">${m.year}${m.inProgress ? " · so far" : m.partial ? " · partial" : ""}</span>`).join("")}</p>
        <ol class="wr-lines">${s.lines.map((t, i) => `<li data-d="${Math.min(7, i + 5)}"><span>${String(i + 1).padStart(2, "0")}</span>${esc(t)}</li>`).join("")}</ol>
        <div class="wr-outro-actions is-left">
          <button type="button" class="wr-btn is-quiet" data-wr="replay">Watch again</button>
          <button type="button" class="wr-btn is-quiet" data-wr="close">Close</button>
        </div>
      </div>`;
    case "live": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.kicker)} · ${y}</p>
      <div class="wr-tour" data-d="2">
        <h2 class="wr-tour-head">${esc(s.headline)}</h2>
        <ol>${s.dates.map((d, i) => `
          <li data-d="${Math.min(7, i + 3)}"><time datetime="${esc(d.date)}">${esc(d.day)}</time><b>${esc(d.name)}</b><small>${esc(d.city)}${d.festival ? " · festival" : ""}</small></li>`).join("")}</ol>
        ${s.more ? `<p class="wr-tour-more">+ ${esc(fmt(s.more))} more ${s.more === 1 ? "night" : "nights"}</p>` : ""}
      </div>
      <p class="wr-facts wr-facts-row" data-d="7">${s.facts.map((f) => `<span>${esc(f)}</span>`).join("")}</p>
      <p class="wr-note" data-d="7">${esc(s.line)}</p>`;
    case "live-heard": case "all-live-heard": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <h2 class="wr-title wr-title-s wr-italic" data-d="2">${esc(s.headline)}</h2>
      <ol class="wr-stubs">${s.items.map((x, i) => `
        <li data-d="${Math.min(7, i + 3)}" class="${s.id === "all-live-heard" && !x.seen ? "is-unseen" : ""}"><b>${esc(x.name)}</b>
          <small>${s.id === "live-heard" ? `Seen ${esc(x.seen)}` : x.seen ? `Seen live ${x.seen === 1 ? "once" : `${esc(fmt(x.seen))} times`}` : "Not yet live"}</small>
          <em>${esc(fmt(x.plays))}<span>plays</span></em></li>`).join("")}</ol>
      ${s.note ? `<p class="wr-note" data-d="7">${esc(s.note)}</p>` : ""}`;
    case "live-effect": {
      const top = Math.max(1, s.before.plays, s.after.plays);
      const bar = (b, cls) => `<div class="wr-effect-bar ${cls}"><em>${esc(fmt(b.plays))}</em><i style="--h:${Math.max(2, Math.round((b.plays / top) * 100))}%"></i><span>${esc(b.label)}</span></div>`;
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-effect" data-d="2" role="img" aria-label="${esc(`${s.name}: ${fmt(s.before.plays)} plays in ${s.before.label}, ${fmt(s.after.plays)} in ${s.after.label}`)}">
        ${bar(s.before, "is-before")}<div class="wr-effect-show" aria-hidden="true"><span>Show</span></div>${bar(s.after, "is-after")}
      </div>
      <div class="wr-bottom">
        <h2 class="wr-title wr-italic" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="4">${esc(s.name)}</p>
        <p class="wr-line" data-d="5">${esc(s.line)} ${esc(fmt(s.before.plays))} ${s.before.plays === 1 ? "play" : "plays"} the month before, ${esc(fmt(s.after.plays))} the month after.</p>
        ${s.note ? `<p class="wr-note" data-d="6">${esc(s.note)}</p>` : ""}
      </div>`;
    }
    case "live-origins": case "all-origins": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
      <ul class="wr-stamps">${s.items.map((x, i) => `
        <li data-d="${Math.min(7, i + 3)}"><b>${esc(x.code || x.name.slice(0, 2).toUpperCase())}</b><span>${esc(x.name)}</span><em>${esc(fmt(x.count))}</em></li>`).join("")}</ul>
      <p class="wr-line" data-d="7">${esc(s.line)}${s.more ? ` And ${esc(fmt(s.more))} more ${s.more === 1 ? "country" : "countries"}.` : ""}</p>
      ${s.note ? `<p class="wr-note" data-d="7">${esc(s.note)}</p>` : ""}`;
    case "live-route": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)} · ${y}</p>
      <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
      <ol class="wr-route">${s.stops.map((x, i) => `<li data-d="${Math.min(7, i + 3)}"><b>${esc(x.city)}</b><time>${esc(x.day)}</time></li>`).join("")}</ol>
      ${s.more ? `<p class="wr-tour-more">+ ${esc(fmt(s.more))} more ${s.more === 1 ? "stop" : "stops"}</p>` : ""}
      <p class="wr-note" data-d="7">${esc(s.line)}</p>`;
    case "live-waited": case "live-first": return `
      <div class="wr-repeat-cover wr-song-cover" data-d="1">${art(s.song, { artist: s.artist, track: s.song, size: "l" })}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">${esc(s.title)}</p>
        <h2 class="wr-title wr-italic wr-title-s" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="4">${esc(s.song)}</p>
        <p class="wr-line" data-d="5">${esc(s.line)}</p>
        ${s.missed ? `<p class="wr-line wr-missed" data-d="6">${esc(s.missed)}</p>` : ""}
        ${note(s.note, 7)}
      </div>`;
    case "next-bill": case "all-next": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-tour" data-d="2">
        <h2 class="wr-tour-head">${esc(s.headline)}</h2>
        <ol>${s.items.map((d, i) => `
          <li data-d="${Math.min(7, i + 3)}"><time datetime="${esc(d.date)}">${esc(d.day)}</time><b>${esc(d.name)}</b><small>${esc(d.city)}${d.ticket ? " · ticket in hand" : ""}</small></li>`).join("")}</ol>
      </div>
      ${s.line ? `<p class="wr-note" data-d="7">${esc(s.line)}</p>` : ""}`;
    case "all-room": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-bottom">
        <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="3">${esc(s.name)}</p>
        <p class="wr-facts" data-d="4"><span>${esc(s.city || "")}</span></p>
        <p class="wr-chips" data-d="5">${s.years.map((x) => `<span>${esc(x)}</span>`).join("")}</p>
        <p class="wr-line" data-d="6">${esc(s.line)}</p>
      </div>`;
    case "all-live": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.kicker)} · all years</p>
      <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
      <div class="wr-ticket" data-d="3"><span class="wr-ticket-admit">Admit one · the first</span>
        <b>${esc(s.first.name)}</b><small>${esc([s.first.venue, s.first.city].filter(Boolean).join(", "))}</small><time>${esc(s.first.day)}</time></div>
      <dl class="wr-rows">${s.rows.map((r, i) => `<div data-d="${i + 4}"><dt>${esc(r.label)}</dt><dd><b>${esc(r.value)}</b><em>${esc(r.n)}</em></dd></div>`).join("")}</dl>
      <p class="wr-facts wr-facts-row" data-d="7">${s.facts.map((f) => `<span>${esc(f)}</span>`).join("")}</p>`;
    case "mixtape": {
      const side = (label, list, d) => `
        <div class="wr-jcard-side" data-d="${d}"><p class="wr-jcard-label">Side ${label}</p>
          <ol>${list.map((m) => `<li class="${m.name ? "" : "is-blank"}"><span class="wr-jcard-m">${esc(m.month)}</span>${m.name
            ? `<b>${esc(m.name)}</b><small>${esc(m.artist || "")}</small>` : `<b>${m.recorded ? "—" : "off record"}</b>`}</li>`).join("")}</ol></div>`;
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)} · ${y}</p>
      <div class="wr-jcard" data-d="2">
        <div class="wr-jcard-shell" aria-hidden="true"><i></i><i></i><span>${y}</span></div>
        <h2 class="wr-jcard-head">${esc(s.headline)}</h2>
        ${side("A", s.sideA, 3)}${side("B", s.sideB, 4)}
      </div>
      <p class="wr-line" data-d="6">${esc(s.line)}</p>
      ${note(s.note, 7)}`;
    }
    case "seasons": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)} · ${y}</p>
      <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
      <ul class="wr-seasons">${s.items.map((x, i) => `
        <li class="is-${esc(x.season.toLowerCase())}" data-d="${i + 3}"><i class="wr-season-mark" aria-hidden="true"></i><span>${esc(x.season)}</span>${art(x.name, { size: "s" })}<b>${esc(x.name)}</b>
          <em>${x.atLeast ? "at least " : ""}${esc(fmt(x.plays))} plays${x.partial ? ` · ${esc(String(x.months))} months` : ""}</em></li>`).join("")}</ul>
      <p class="wr-line" data-d="7">${esc(s.line)}</p>
      ${note(s.note, 7)}`;
    case "loyal": case "all-loyal": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}${s.year === "all" ? " · all years" : ` · ${y}`}</p>
      <div class="wr-bottom">
        <div class="wr-loyal-num" data-d="2"><span data-count="${esc(String(s.weeks))}">${esc(fmt(s.weeks))}</span><small>weeks in a row</small></div>
        <h2 class="wr-title wr-italic wr-title-s" data-d="3">${esc(s.headline)}</h2>
        <p class="wr-name" data-d="4">${esc(s.name)}</p>
        ${s.strip ? `<p class="wr-weeks" data-d="5" aria-hidden="true">${s.strip.map((k) => `<i class="is-${k}"></i>`).join("")}</p>` : ""}
        <p class="wr-line" data-d="5">${esc(s.line)}</p>
        ${note(s.note, 6)}
      </div>`;
    case "age": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)} · ${y}</p>
      <div class="wr-age-year" data-d="2" aria-hidden="true">${esc(String(s.released))}</div>
      <h2 class="wr-title wr-italic wr-title-s" data-d="3">${esc(s.headline)}</h2>
      <ul class="wr-decades" data-d="4">${s.decades.map((d) => `<li style="--w:${Math.max(2, Math.min(100, Number(d.share) || 0))}%"><span>${esc(d.decade)}</span><i></i><em>${esc(String(d.share))}%</em></li>`).join("")}</ul>
      <p class="wr-line" data-d="5">${esc(s.line)}</p>
      <p class="wr-line wr-missed" data-d="6">The oldest: "${esc(s.oldest.name)}", ${esc(s.oldest.artist || "")} (${esc(String(s.oldest.released))}).</p>
      ${note(s.note, 7)}`;
    case "home-world": case "all-home-world": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}${s.year === "all" ? " · all years" : ` · ${y}`}</p>
      <h2 class="wr-title wr-italic" data-d="2">${esc(s.headline)}</h2>
      <div class="wr-split" data-d="3" style="--home:${Math.max(0, Math.min(100, Number(s.home.share) || 0))}%"><b>${esc(s.home.code)}</b><i></i><span>world</span></div>
      <ul class="wr-stamps">${s.items.map((x, i) => `
        <li data-d="${Math.min(7, i + 4)}"><b>${esc(x.code)}</b><span>${esc(x.name)}</span><em>${esc(String(x.share))}%</em></li>`).join("")}</ul>
      <p class="wr-line" data-d="7">${esc(s.line)}${s.more ? ` And ${esc(fmt(s.more))} more ${s.more === 1 ? "country" : "countries"}.` : ""}</p>
      ${note(s.note, 7)}`;
    default: return "";
  }
}

/** Plain-language label of a story, for screen readers and the folio. */
const STORY_LABEL = {
  "my-creations": "My Creations",
  intro: "Introduction", time: "Listening time", plays: "Days with music", "top-artist": "Number one", "top-artists": "Your five",
  "top-tracks": "Songs you returned to", "top-albums": "Albums you stayed with", discoveries: "New on record", "first-year": "Where it begins",
  rhythm: "Your rhythm", moments: "The fullest month", method: "Liner notes", outro: "The end", repeat: "On repeat", constant: "The constant",
  "all-intro": "All years", "all-count": "The long count", "all-skyline": "Year by year", "all-ones": "Number ones", "all-artists": "Artists of your record",
  "all-tracks": "Songs of your record", "all-albums": "Albums of your record", "all-longest": "The long run", "all-outro": "The end", "all-notes": "Liner notes",
  live: "Nights out", "live-heard": "Seen live, played back", "live-effect": "After the show", "live-origins": "On stage, by country",
  "all-live": "Nights out", "all-live-heard": "Your record, live", "all-origins": "On stage, by country",
  "live-route": "The route", "live-waited": "The song you waited for", "live-first": "From the stage", "next-bill": "Next on the bill",
  "all-room": "Your room", "all-next": "Next on the bill",
  mixtape: "The year as a mixtape", seasons: "Seasons", loyal: "Most loyal", "all-loyal": "Most loyal", age: "Musical age",
  "home-world": "Home and away", "all-home-world": "Home and away",
};

/** Each story is a print: on paper, on the first ink, on the second, or on black. */
const PRINT = {
  "my-creations": "paper",
  intro: "i1", rhythm: "paper", plays: "i2", time: "paper", discoveries: "i1", "first-year": "i1", "top-albums": "paper", "top-tracks": "i2",
  repeat: "paper", "top-artists": "k", "top-artist": "i1", constant: "i2", moments: "paper", outro: "i1", method: "paper",
  "all-intro": "k", "all-count": "i1", "all-skyline": "paper", "all-ones": "i2", "all-artists": "k", "all-tracks": "paper", "all-albums": "i1",
  "all-longest": "i2", "all-outro": "k", "all-notes": "paper",
  live: "k", "live-heard": "paper", "live-effect": "i2", "live-origins": "paper",
  "all-live": "i2", "all-live-heard": "paper", "all-origins": "i1",
  "live-route": "i1", "live-waited": "paper", "live-first": "i1", "next-bill": "k", "all-room": "k", "all-next": "paper",
  mixtape: "k", seasons: "paper", loyal: "i2", "all-loyal": "i2", age: "i1", "home-world": "paper", "all-home-world": "paper",
};
/** Two inks per year, like a two-colour poster run (6 sets; "all years" uses the first). */
export const inkSet = (year) => (year === "all" ? 0 : ((Number(year) % 6) + 6) % 6);

/** How many artists a period's list may hold when matching the concert archive (the server's own bound). */
const LIVE_LIMIT = 500;
/** Time and place: how much is read, and how long the deck waits for catalogue answers (the rest arrive for next time). */
const SEASON_ARTISTS = 50, LOYAL_ARTISTS = 100, AGE_SONGS = 20, HOME_ARTISTS = 30, LOOKUP_WAIT = 2_500;

/** How long a story stays before moving on: enough to read it, never rushed. */
export function storyDuration(words) {
  return Math.max(5_000, Math.min(12_000, 3_500 + 220 * (Number(words) || 0)));
}

/**
 * Mount Wrapped into Self.
 * @param {HTMLElement} root
 * @param {{ el: Function, esc: Function, client: { wrapped: Function, coverage: Function }, auth: { isSignedIn(): boolean, onChange(fn): () => void },
 *           artworkFor?: Function, now?: () => number, doc?: Document, base?: string, win?: Window }} deps
 */
export function mountWrapped(root, { esc, client, auth, artworkFor = () => ({}), coverFor = null, songFor = null, playSong = null, countryFor = null, home = null,
  live = () => null, now = () => Date.now(), doc = globalThis.document, base = doc?.baseURI, win = globalThis.window, lookupWait = LOOKUP_WAIT }) {
  let state = { phase: "idle", years: [], coverage: null, projection: null, timezone: "UTC", error: null };
  let gen = 0;
  let player = null;

  const projectionOf = (meta) => (meta ? { build_id: meta.build_id, projection_run_id: meta.projection_run_id, projection_hash: meta.projection_hash } : null);
  const today = () => localDate(now(), state.timezone);

  async function loadIndex({ fresh = false } = {}) {
    if (!auth.isSignedIn()) { state = { ...state, phase: "signed_out", years: [], coverage: null, projection: null }; draw(); return null; }
    const mine = ++gen;
    state = { ...state, phase: "loading", error: null };
    draw();
    try {
      const list = await client.wrapped(null, { fresh });
      const projection = projectionOf(list?.meta);
      const coverage = await client.coverage({ fresh, projection });
      if (mine !== gen) return null;
      state = { phase: "ready", years: (list?.years || []).map(Number).filter(Number.isInteger), coverage, projection,
        timezone: list?.meta?.timezone || "UTC", error: null };
    } catch (e) {
      if (mine !== gen) return null;
      state = { ...state, phase: "error", error: e?.code || "error", years: [], coverage: null, projection: null };
    }
    draw();
    return mine;
  }

  /** The owner's concert archive and artist origins, as the app holds them (public site data; read here, never sent). */
  const concertsHeld = () => { const l = live(); return Array.isArray(l?.concerts) && l.concerts.length ? l : null; };

  /**
   * Encore: the concert archive next to the record. Reads only exact plays
   * (the year's top artists, and the months around each concert) from the
   * same projection. A projection change propagates (the deck re-reads);
   * any other failure leaves the deck without an encore.
   */
  async function encoreInputs(year, projection, res) {
    const l = concertsHeld();
    if (!l) return [];
    const t = today();
    const origins = l.origins && typeof l.origins === "object" ? l.origins : {};
    try {
      const planned = Array.isArray(l.planned) ? l.planned : [];
      const setlists = l.setlists && typeof l.setlists === "object" ? l.setlists : null;
      if (year === "all") return buildLiveAll({ concerts: l.concerts, origins, top: res.top?.artist || [], today: t, planned });
      const opt = { projection };
      const months = liveMonths(l.concerts, year, t);
      if (String(year) !== t.slice(0, 4) && !months.length && !l.concerts.some((c) => String(c?.date || "").startsWith(`${year}-`))) return [];
      const [yr, ...per] = await Promise.all([client.top("artist", String(year), LIVE_LIMIT, opt),
        ...months.map((m) => client.top("artist", m, LIVE_LIMIT, opt))]);
      // Songs on the night: the year's songs and every song's first play (only with setlists).
      const [ytr, atr] = setlists ? await Promise.all([client.top("track", String(year), LIVE_LIMIT, opt), client.top("track", "all", LIVE_LIMIT, opt)]) : [];
      // Two names of one artist (an explicit alias) add up.
      const toMap = (items) => {
        const m = new Map();
        for (const x of items || []) {
          const k = liveKey(x.name), e = m.get(k);
          m.set(k, { name: e?.name || x.name, plays: (e?.plays || 0) + (Number(x.plays) || 0) });
        }
        return m;
      };
      const played = toMap(yr?.items);
      const monthPlays = {};
      months.forEach((m, i) => { monthPlays[m] = new Map([...toMap(per[i]?.items)].map(([k, v]) => [k, v.plays])); });
      const recorded = (ym) => yearCoverage(Number(ym.slice(0, 4)), state.coverage, t).months[Number(ym.slice(5, 7)) - 1] === "recorded";
      const overlap = [...new Set([yr, ...per].flatMap((r) => (Array.isArray(r?.possible_double_count_months) ? r.possible_double_count_months : [])))];
      return buildLive({ year, concerts: l.concerts, origins, played, playedFull: (yr?.items || []).length < LIVE_LIMIT, monthPlays, recorded, overlap, today: t,
        setlists, tracks: ytr?.items || [], allTracks: atr?.items || [], planned });
    } catch (e) {
      if (e?.code === "projection_mismatch") throw e;
      return [];
    }
  }

  /** Catalogue answers that arrive in time: the rest keep looking (and are remembered) for next time. */
  function inTime(jobs) {
    let open = true;
    const out = jobs.map(() => null);
    const wrapped = jobs.map((job, i) => Promise.resolve().then(job).then((v) => { if (open) out[i] = v ?? null; }, () => {}));
    return Promise.race([Promise.all(wrapped), new Promise((r) => setTimeout(r, lookupWait))]).then(() => { open = false; return out; });
  }

  /** Home and away: the artists' countries, from the concert archive's origins first, then the catalogue. */
  async function homeInputs(id, year, items) {
    if (!home) return null;
    const origins = concertsHeld()?.origins || {};
    const list = (items || []).slice(0, HOME_ARTISTS).map((x) => ({ name: String(x?.name || ""), plays: Number(x?.plays) || 0,
      country: /^[A-Z]{2}$/.test(origins?.[liveKey(x?.name)]?.country || "") ? origins[liveKey(x.name)].country : null }));
    const ask = list.filter((a) => !a.country);
    if (ask.length && typeof countryFor === "function") {
      const found = await inTime(ask.map((a) => () => countryFor({ artist: a.name })));
      ask.forEach((a, i) => { if (/^[A-Z]{2}$/.test(found[i] || "")) a.country = found[i]; });
    }
    return homeStory(id, year, list, home);
  }

  /**
   * Time and place: the year as a mixtape, its seasons, the most loyal
   * artist, its musical age, and home and away. Every read is from the same
   * projection; a projection change propagates (the deck re-reads), any
   * other failure only leaves a story out.
   */
  async function timeInputs(year, projection, res) {
    const opt = { projection };
    const t = today();
    const keep = (p) => p.catch((e) => { if (e?.code === "projection_mismatch") throw e; return null; });
    const loyal = typeof client.weeklySeries === "function"
      ? keep(client.weeklySeries(0, LOYAL_ARTISTS, opt).then((series) => loyalStory(year === "all" ? "all-loyal" : "loyal", year, series, t))) : Promise.resolve(null);
    if (year === "all") {
      const hw = home ? keep(client.top("artist", "all", HOME_ARTISTS, opt).then((r) => homeInputs("all-home-world", "all", r?.items))) : Promise.resolve(null);
      return Promise.all([loyal, hw]);
    }
    const cov = yearCoverage(year, state.coverage, t);
    const yms = cov.months.map((m, i) => ({ ym: `${year}-${String(i + 1).padStart(2, "0")}`, recorded: m === "recorded" }))
      .map((m) => ({ ...m, recorded: m.recorded && m.ym <= t.slice(0, 7) }));
    const months = keep(Promise.all(yms.map(async (m) => {
      if (!m.recorded) return { recorded: false, track: null, items: [] };
      const [tr, ar] = await Promise.all([client.top("track", m.ym, 1, opt), client.top("artist", m.ym, SEASON_ARTISTS, opt)]);
      return { recorded: true, track: tr?.items?.[0] || null, items: ar?.items || [] };
    })));
    const age = typeof songFor === "function" ? keep(client.top("track", String(year), AGE_SONGS, opt).then(async (r) => {
      const songs = (r?.items || []).filter((x) => x?.name && x?.artist);
      const info = await inTime(songs.map((x) => () => songFor({ artist: x.artist, track: x.name })));
      return ageStory(year, songs.map((x, i) => ({ name: x.name, artist: x.artist, plays: Number(x.plays) || 0, released: Number.isInteger(info[i]?.released) ? info[i].released : null })), songs.length);
    })) : Promise.resolve(null);
    const hw = home ? keep(client.top("artist", String(year), HOME_ARTISTS, opt).then((r) => homeInputs("home-world", year, r?.items))) : Promise.resolve(null);
    const [m, ...rest] = await Promise.all([months, loyal, age, hw]);
    return [m ? mixtapeStory(year, m) : null, m ? seasonsStory(year, m, SEASON_ARTISTS) : null, ...rest];
  }

  /** Everything the "all years" deck needs, from the index's projection. */
  async function allTimeInputs(projection) {
    const opt = { projection };
    const [stats, ta, tt, tal] = await Promise.all([
      client.stats("year", opt), client.top("artist", "all", concertsHeld() ? LIVE_LIMIT : 5, opt), client.top("track", "all", 5, opt), client.top("album", "all", 5, opt)]);
    const ones = {};
    await Promise.all(state.years.map(async (y) => { ones[y] = (await client.top("artist", String(y), 1, opt))?.items?.[0] || null; }));
    return { rows: stats?.rows || [], top: { artist: ta?.items || [], track: tt?.items || [], album: tal?.items || [] }, ones,
      overlapMonths: Array.isArray(ta?.possible_double_count_months) ? ta.possible_double_count_months : [] };
  }

  /** The deck for a year (or "all"), from the SAME projection as the index (re-reading everything once if it changed). */
  async function deckFor(year) {
    const superseded = () => Object.assign(new Error("superseded"), { code: "superseded" });
    let mine = gen;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = year === "all" ? await allTimeInputs(state.projection) : await client.wrapped(year, { projection: state.projection });
        const [encore, time] = await Promise.all([encoreInputs(year, state.projection, res), timeInputs(year, state.projection, res)]);
        res = { ...res, encore, time };
      } catch (e) {
        if (e?.code !== "projection_mismatch" || attempt > 0) throw e;
        // The statistics changed since the list was read: start again from the new projection.
        const next = await loadIndex({ fresh: true });
        if (!next || next !== gen) throw superseded();
        mine = next;
        continue;
      }
      // A session change (or a newer index) while this was in flight: drop it.
      if (mine !== gen || state.phase !== "ready") throw superseded();
      if (year === "all") return withEncore(withTime(buildAllTime({ ...res, coverage: state.coverage, today: today() }), res.time), res.encore);
      return withEncore(withTime(buildWrapped({ year, doc: res?.wrapped, coverage: state.coverage, years: state.years, today: today() }), res.time), res.encore);
    }
    return null;
  }

  function draw() {
    const signedIn = auth.isSignedIn();
    let body = "";
    if (!signedIn || state.phase === "signed_out") {
      body = `<p class="wr-entry-msg">${esc(errorText("signed_out"))}</p>`;
    } else if (state.phase === "loading" || state.phase === "idle") {
      body = `<div class="wr-entry-years is-loading" aria-busy="true">${"<span class='wr-entry-ghost'></span>".repeat(3)}</div>`;
    } else if (state.phase === "error") {
      body = `<p class="wr-entry-msg">${esc(errorText(state.error))}</p>
        ${["projection_not_ready", "no_active_build", "signed_out", "not_owner"].includes(state.error) ? "" : `<button type="button" class="wr-btn is-quiet" data-wr="retry">Try again</button>`}`;
    } else if (!state.years.length) {
      body = `<p class="wr-entry-msg">No year has counted plays yet. Your Year in Record appears with your first statistics.</p>`;
    } else {
      const t = today();
      const chips = yearChips(state.years, t);
      // All years: only when there is more than one year to put together.
      const all = chips.length > 1 ? `
        <button type="button" class="wr-entry-year is-all wr-inks-0" data-wr="open" data-year="all" aria-label="All years, on record">
          <span class="wr-entry-tag">All years</span>
          <span class="wr-entry-num"><span>${chips.at(-1).year}</span><span>${chips[0].year}</span></span>
          <span class="wr-entry-play" aria-hidden="true"></span>
        </button>` : "";
      body = `<div class="wr-entry-years">${all}${chips.map((c, i) => `
        <button type="button" class="wr-entry-year wr-inks-${inkSet(c.year)}${i === 0 ? " is-latest" : ""}" data-wr="open" data-year="${c.year}" aria-label="${c.year}, ${c.inProgress ? "so far" : "in record"}">
          <span class="wr-entry-tag">${c.inProgress ? "So far" : "In record"}</span>
          <span class="wr-entry-num"><span>${String(c.year).slice(0, 2)}</span><span>${String(c.year).slice(2)}</span></span>
          <span class="wr-entry-play" aria-hidden="true"></span>
        </button>`).join("")}</div>
        ${companionOnlyVault(state.coverage) ? `<p class="wr-entry-note">Recorded by Companion on your phone, so far. Your earlier listening isn't in the vault yet, so this isn't your complete history.</p>` : ""}`;
    }
    root.innerHTML = `
      <div class="wr-entry">
        <p class="wr-entry-kicker">${BRAND}</p>
        <h2 class="wr-entry-title" id="wrapped-heading">Your years, <em>on record</em></h2>
        <p class="wr-entry-tagline">${esc(TAGLINE)}</p>
        ${body}
      </div>`;
  }

  async function open(year, trigger) {
    if (player) player.close({ restore: false });
    const shell = createPlayer({ esc, doc, win, year, artworkFor, coverFor, songFor, playSong, base,
      onClose: (restore) => { if (player === shell) player = null; if (restore) trigger?.focus?.({ preventScroll: true }); },
      onYear: (y) => open(y, trigger) });
    player = shell;
    try {
      const deck = await deckFor(year);
      if (player !== shell) return;
      if (!deck?.available) { shell.fail(year === "all" ? "Nothing is on record yet." : "This year has no record yet."); return; }
      shell.play(deck);
    } catch (e) {
      if (player === shell) shell.fail(errorText(e?.code));
    }
  }

  root.addEventListener("click", (ev) => {
    const b = ev.target?.closest?.("[data-wr]");
    if (!b) return;
    if (b.dataset.wr === "open") void open(b.dataset.year === "all" ? "all" : Number(b.dataset.year), b);
    if (b.dataset.wr === "retry") void loadIndex({ fresh: true });
  });

  // Any session change: close, forget everything, start again.
  const off = auth.onChange(() => {
    gen++;
    player?.close({ restore: false });
    player = null;
    state = { phase: "idle", years: [], coverage: null, projection: null, timezone: "UTC", error: null };
    void loadIndex();
  });

  void loadIndex();
  return {
    refresh: () => loadIndex({ fresh: true }),
    open: (year) => open(year, null),
    /** The story deck for a year (no player): what open() would show. */
    deck: (year) => deckFor(year),
    get state() { return { phase: state.phase, years: [...state.years], open: !!player }; },
    dispose() { off?.(); gen++; player?.close({ restore: false }); player = null; },
  };
}

// ---------------------------------------------------------------------------
// The full-screen player
// ---------------------------------------------------------------------------
function createPlayer({ esc, doc, win, year, artworkFor, coverFor = null, songFor = null, playSong = null, base, onClose, onYear }) {
  const reduced = !!win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const node = doc.createElement("div");
  node.className = `wr-player is-loading wr-inks-${inkSet(year)}`;
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-modal", "true");
  node.setAttribute("aria-label", year === "all" ? "The Year in Record, all years" : `The Year in Record, ${year}`);
  node.tabIndex = -1;
  node.innerHTML = `
    <svg class="wr-defs" width="0" height="0" aria-hidden="true" focusable="false"><filter id="wr-spray" x="-5%" y="-5%" width="110%" height="110%">
      <feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="1" seed="7" result="n"/>
      <feDisplacementMap in="SourceGraphic" in2="n" scale="2.6" xChannelSelector="R" yChannelSelector="G"/></filter></svg>
    <div class="wr-bg" aria-hidden="true"></div>
    <div class="wr-bars" aria-hidden="true"></div>
    <div class="wr-top">
      <span class="wr-top-year">${year === "all" ? "All years" : esc(String(year))}</span>
      <span class="wr-top-label" aria-live="polite"></span>
      ${typeof playSong === "function" ? `<button type="button" class="wr-icon wr-play" data-wr="play" hidden aria-label="Play on Spotify"><span class="wr-i-play"></span></button>` : ""}
      ${typeof songFor === "function" ? `<button type="button" class="wr-icon wr-sound" data-wr="sound" aria-pressed="false" aria-label="Sound off. Play song previews"><span class="wr-i-sound"></span></button>` : ""}
      <button type="button" class="wr-icon" data-wr="pause" aria-label="Pause"><span class="wr-i-pause"></span></button>
      <button type="button" class="wr-icon" data-wr="close" aria-label="Close"><span class="wr-i-close"></span></button>
    </div>
    <div class="wr-stage"><div class="wr-loader" aria-label="Loading"><i></i><i></i><i></i></div></div>
    <button type="button" class="wr-tap wr-tap-prev" data-wr="prev" aria-label="Previous story"></button>
    <button type="button" class="wr-tap wr-tap-next" data-wr="next" aria-label="Next story"></button>
    <p class="wr-paused" aria-hidden="true">Paused</p>
    <p class="wr-hint" aria-hidden="true"></p>
    <p class="wr-mark" aria-hidden="true">${esc(BRAND)} · ${year === "all" ? "all years" : esc(String(year))}</p>`;
  doc.body.appendChild(node);
  doc.documentElement.classList.add("wr-open");
  node.focus({ preventScroll: true });

  let deck = null, index = 0, paused = false, held = false, closed = false;
  let timer = null, startedAt = 0, remaining = 0, raf = 0, duration = 0, lastAuto = 0;
  const bars = node.querySelector(".wr-bars");
  const stage = node.querySelector(".wr-stage");
  const label = node.querySelector(".wr-top-label");
  const pauseBtn = node.querySelector('[data-wr="pause"]');
  const hint = node.querySelector(".wr-hint");
  let hintTimer = null;

  // ---- sound: 30-second previews, off until the owner turns it on (kept in memory only) ----
  const soundBtn = node.querySelector('[data-wr="sound"]');
  let soundOn = false, audio = null, audioFor = null, fadeTimer = null, soundAsk = 0;
  function fade(el, to, then) {
    clearInterval(fadeTimer);
    const step = (to - el.volume) / 8;
    let n = 0;
    fadeTimer = setInterval(() => {
      n++;
      el.volume = Math.max(0, Math.min(1, n >= 8 ? to : el.volume + step));
      if (n >= 8) { clearInterval(fadeTimer); then?.(); }
    }, 40);
  }
  function stopSound() {
    soundAsk++;
    const a = audio;
    audio = null; audioFor = null;
    if (a) fade(a, 0, () => { a.pause(); a.removeAttribute("src"); try { a.load(); } catch { /* ignore */ } });
  }
  function holdSound(h) {
    if (!audio) return;
    if (h) audio.pause();
    else if (soundOn) audio.play()?.catch?.(() => {});
  }
  // ---- play on Spotify: the story's own song, through the app's injected playSong ----
  const playBtn = node.querySelector('[data-wr="play"]');
  function syncPlay() {
    if (!playBtn) return;
    const q = deck ? soundOf(deck.stories[index]) : null;
    playBtn.hidden = !q;
    playBtn.setAttribute("aria-label", q ? `Play ${q.track} on Spotify` : "Play on Spotify");
  }
  function playOnSpotify() {
    const q = deck ? soundOf(deck.stories[index]) : null;
    if (!q || typeof playSong !== "function") return;
    if (soundOn) setSound(false);
    setPaused(true);
    playSong(q.track, q.artist);
  }

  /** Play the current story's song, if it has one and a preview is found; otherwise silence. */
  function syncSound() {
    const q = soundOn && deck ? soundOf(deck.stories[index]) : null;
    const key = q ? `${q.artist}|${q.track}` : null;
    if (key && key === audioFor) { holdSound(paused || held); return; }
    stopSound();
    if (!q) return;
    const ask = ++soundAsk;
    Promise.resolve().then(() => songFor(q)).then((info) => {
      if (ask !== soundAsk || closed || !soundOn || !isPreviewURL(info?.preview)) return;
      const a = doc.createElement("audio");
      a.preload = "auto"; a.volume = 0;
      a.src = info.preview;
      audio = a; audioFor = key;
      if (paused || held) return;
      const p = a.play();
      (p?.then ? p : Promise.resolve()).then(() => { if (audio === a) fade(a, 0.8); }, () => { if (audio === a) audio = null; });
    }, () => {});
  }
  function setSound(on) {
    soundOn = on;
    if (soundBtn) {
      soundBtn.setAttribute("aria-pressed", String(on));
      soundBtn.setAttribute("aria-label", on ? "Sound on. Turn song previews off" : "Sound off. Play song previews");
      soundBtn.classList.toggle("is-on", on);
    }
    syncSound();
  }

  // "Back" closes the player (the entry carries no data).
  let pushed = false;
  try { win?.history?.pushState?.({ wrapped: true }, ""); pushed = true; } catch { /* ignore */ }
  const onPop = () => close({ fromHistory: true });
  win?.addEventListener?.("popstate", onPop);

  function schedule() {
    clearTimeout(timer);
    // It stops at the end; the liner notes after it are read at one's own pace.
    if (reduced || paused || held || !deck || index >= lastAuto) return;
    startedAt = Date.now();
    timer = setTimeout(() => go(index + 1), remaining);
  }
  function setPaused(p) {
    if (p && !paused) remaining = Math.max(0, remaining - (Date.now() - startedAt));
    paused = p;
    node.classList.toggle("is-paused", paused || held);
    pauseBtn.setAttribute("aria-label", paused ? "Play" : "Pause");
    pauseBtn.firstElementChild.className = paused ? "wr-i-play" : "wr-i-pause";
    holdSound(paused || held);
    schedule();
  }
  function hold(h) {
    if (h === held) return;
    if (h) remaining = Math.max(0, remaining - (Date.now() - startedAt));
    held = h;
    node.classList.toggle("is-paused", paused || held);
    node.classList.toggle("is-held", held);   // a clean frame: the chrome steps back while held
    holdSound(paused || held);
    schedule();
  }

  function countUp(scope) {
    cancelAnimationFrame(raf);
    const els = [...scope.querySelectorAll("[data-count]")];
    if (reduced || !els.length) return;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 1400);
      const e = 1 - Math.pow(1 - k, 4);
      for (const x of els) x.textContent = fmt(Number(x.dataset.count) * e);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  // Covers from the public catalogues (coverFor, injected by the app): each
  // stencil marked with data-cover-* is replaced once its image has loaded;
  // until then, or if there is none, the stencil stays.
  const coverQuery = (el) => ({ artist: el.dataset.coverArtist, album: el.dataset.coverAlbum || null, track: el.dataset.coverTrack || null });
  function lookCover(q) {
    if (typeof coverFor !== "function") return Promise.resolve(null);
    return Promise.resolve().then(() => coverFor(q)).then((url) => (isCoverURL(url) ? url : null), () => null);
  }
  function upgradeCovers(el) {
    for (const span of el.querySelectorAll("[data-cover-artist]")) {
      lookCover(coverQuery(span)).then((url) => {
        if (!url || closed || !span.isConnected) return;
        const img = doc.createElement("img");
        img.alt = ""; img.decoding = "async"; img.referrerPolicy = "no-referrer";
        img.addEventListener("load", () => {
          if (!span.isConnected) return;
          span.replaceChildren(img);
          span.classList.remove("is-stencil");
          span.classList.add("is-cover");
        }, { once: true });
        img.src = url;
      });
    }
  }
  // Look every cover of the deck up as soon as it opens (lookups are cached), so they are ready in time.
  function prefetchCovers(d) {
    if (typeof coverFor !== "function") return;
    const tmp = doc.createElement("div");
    tmp.innerHTML = d.stories.map((s) => storyHTML(s, { esc, artworkFor, base })).join("");
    for (const el of tmp.querySelectorAll("[data-cover-artist]")) {
      lookCover(coverQuery(el)).then((url) => { if (url && !closed) { const im = doc.createElement("img"); im.referrerPolicy = "no-referrer"; im.src = url; } });
    }
  }

  function go(i) {
    if (!deck || closed) return;
    const n = deck.stories.length;
    const next = Math.max(0, Math.min(n - 1, i));
    const dir = next >= index ? "fwd" : "back";
    index = next;
    const s = deck.stories[index];
    [...bars.children].forEach((b, k) => { b.className = k < index ? "is-done" : k === index ? "is-now" : ""; });
    // Restart the current bar's fill.
    const now = bars.children[index];
    if (now) { now.className = ""; void now.offsetWidth; now.className = "is-now"; }
    const old = stage.querySelector(".wr-story.is-in");
    if (old) { old.classList.remove("is-in"); old.classList.add(dir === "fwd" ? "is-out" : "is-out-back"); setTimeout(() => old.remove(), reduced ? 0 : 520); }
    const story = doc.createElement("article");
    story.className = `wr-story wr-s-${s.id} wr-mode-${deck.framing.mode} ${dir === "back" ? "from-back" : ""}`;
    story.setAttribute("aria-roledescription", "story");
    story.setAttribute("aria-label", `${STORY_LABEL[s.id] || ""}, ${index + 1} of ${n}`);
    story.innerHTML = storyHTML(s, { esc, artworkFor, base });
    stage.appendChild(story);
    upgradeCovers(story);
    node.dataset.story = s.id;
    node.dataset.print = PRINT[s.id] || "paper";
    node.classList.toggle("is-last", index >= lastAuto);
    label.textContent = `${String(index + 1).padStart(2, "0")} / ${String(n).padStart(2, "0")}`;
    duration = storyDuration((story.textContent || "").trim().split(/\s+/).length);
    bars.style.setProperty("--dur", `${duration}ms`);
    void story.offsetWidth;
    story.classList.add("is-in");
    countUp(story);
    remaining = duration;
    schedule();
    syncSound();
    syncPlay();
  }

  function play(d) {
    if (closed) return;
    deck = d;
    prefetchCovers(d);
    node.classList.remove("is-loading");
    node.classList.add(`wr-mode-${d.framing.mode}`);
    lastAuto = Math.max(0, d.stories.findIndex((x) => x.id === "outro" || x.id === "all-outro"));
    if (!lastAuto) lastAuto = d.stories.length - 1;
    bars.innerHTML = d.stories.map(() => "<span><i></i></span>").join("");
    stage.innerHTML = "";
    go(0);
    // A first hint, kept in memory only: how to move. Reduced motion never advances, so it stays.
    hint.textContent = reduced ? "Tap the right side to continue" : "Tap for next · hold to pause";
    node.classList.add("has-hint");
    if (!reduced) hintTimer = setTimeout(() => node.classList.remove("has-hint"), 3_200);
  }

  function fail(text) {
    if (closed) return;
    node.classList.remove("is-loading");
    stage.innerHTML = `<article class="wr-story wr-s-error is-in"><div class="wr-center"><p class="wr-kicker">${esc(BRAND)} · ${esc(String(year))}</p>
      <h2 class="wr-title">${esc(text)}</h2><div class="wr-outro-actions"><button type="button" class="wr-btn is-quiet" data-wr="close">Close</button></div></div></article>`;
  }

  function close({ restore = true, fromHistory = false } = {}) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(hintTimer);
    cancelAnimationFrame(raf);
    soundOn = false;
    const a = audio;
    soundAsk++; audio = null; audioFor = null; clearInterval(fadeTimer);
    if (a) { a.pause(); a.removeAttribute("src"); }
    win?.removeEventListener?.("popstate", onPop);
    doc.removeEventListener("keydown", onKey, true);
    doc.removeEventListener("visibilitychange", onVis);
    if (pushed && !fromHistory) { try { win.history.back(); } catch { /* ignore */ } }
    node.classList.add("is-closing");
    doc.documentElement.classList.remove("wr-open");
    setTimeout(() => node.remove(), reduced ? 0 : 280);
    deck = null;
    onClose?.(restore);
  }

  // ---- input -------------------------------------------------------------
  node.addEventListener("click", (ev) => {
    const b = ev.target?.closest?.("[data-wr]");
    if (!b || suppressClick) { suppressClick = false; return; }
    const act = b.dataset.wr;
    if (act === "close") close();
    else if (act === "pause") setPaused(!paused);
    else if (act === "sound") setSound(!soundOn);
    else if (act === "play") playOnSpotify();
    else if (act === "next") { if (deck && index >= deck.stories.length - 1) return; node.classList.remove("has-hint"); go(index + 1); }
    else if (act === "prev") go(index - 1);
    else if (act === "replay") go(0);
    else if (act === "notes") go(index + 1);
    else if (act === "year") { const y = Number(b.dataset.year); close({ restore: false }); onYear?.(y); }
  });
  function onKey(ev) {
    if (closed) return;
    if (ev.key === "Escape") { ev.preventDefault(); close(); }
    else if (ev.key === "ArrowRight") { ev.preventDefault(); go(index + 1); }
    else if (ev.key === "ArrowLeft") { ev.preventDefault(); go(index - 1); }
    else if (ev.key === "Home") { ev.preventDefault(); go(0); }
    else if (ev.key === "End") { ev.preventDefault(); go(lastAuto); }
    else if (ev.key === " " && !ev.target?.closest?.("button")) { ev.preventDefault(); setPaused(!paused); }
    else if (ev.key === "Tab") {
      // Keep focus inside the dialog.
      const f = [...node.querySelectorAll("button")].filter((b) => b.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f.at(-1);
      if (ev.shiftKey && doc.activeElement === first) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && doc.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  }
  doc.addEventListener("keydown", onKey, true);
  const onVis = () => hold(doc.visibilityState === "hidden");
  doc.addEventListener("visibilitychange", onVis);

  // Press and hold pauses; a swipe down closes; a sideways swipe navigates.
  let down = null, holdTimer = null, suppressClick = false;
  node.addEventListener("pointerdown", (ev) => {
    if (ev.target?.closest?.(".wr-top, .wr-btn, .wr-yearchip")) return;
    node.classList.remove("has-hint");
    down = { x: ev.clientX, y: ev.clientY, t: Date.now() };
    holdTimer = setTimeout(() => hold(true), 220);
  });
  const release = (ev) => {
    clearTimeout(holdTimer);
    if (!down) return;
    const dx = ev.clientX - down.x, dy = ev.clientY - down.y, dt = Date.now() - down.t;
    const wasHeld = held;
    down = null;
    hold(false);
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) { suppressClick = true; close(); return; }
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) { suppressClick = true; go(index + (dx < 0 ? 1 : -1)); return; }
    if (wasHeld || dt > 260) suppressClick = true;   // a hold is not a tap
  };
  node.addEventListener("pointerup", release);
  node.addEventListener("pointercancel", () => { clearTimeout(holdTimer); down = null; hold(false); });

  return { play, fail, close, get index() { return index; } };
}

export { SOURCE_NAME };
