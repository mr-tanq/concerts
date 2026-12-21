// night-page.js — a Night, #/night/<id> (Master Spec §4.3, §4.4).
//
// One page, three moments:
//   before / today   Concert Day: Tonight, running order (announced times
//                    only), support, warm-up, your history, tickets and
//                    practical details, "Close your phone. Remember the night."
//   the morning after  "I was there", an optional rating, one line, an
//                    optional photo; the setlist fills in by itself
//   after            the night in the Archive: your rating, line and photo,
//                    the Setlist You Lived, the Echo, who you saw
// Every write goes through the app's existing repository writer (mutate),
// like today's notes. The page holds everything the classic sheet did (who
// you saw, the note, the listing photo, removing a night, sharing, a change
// of plan), through the same functions; rare tools start folded.

import { venueKey } from "../archive-stats.js";
import { scheduleRows, scheduleCountdown, artistLabel } from "../concert-schedule.js";
import { attachScheduleRefresh } from "../schedule-refresh.js";
import { artistKeys, seriesFor } from "./artist-identity.js";
import { echoFor, echoSentence, renderEcho, echoVisible, echoLabel, ECHO_LEGEND } from "./echo.js";
import { livedMarks, trustedSetlists, livedSongCredits, livedSummary, livedCounts, readLived } from "./setlist-lived.js";
import { draftFrom, moveSong, setsFromDraft, isManual, isReference, MAX_SONGS } from "../setlist-edit.js";
import { esc, node, icon, sectionLabel, landscapeArt, pageBar, wireBar, wireDoors, routeAttrs, longDate, dayMonthYear, plural, shortDate, listeningNote } from "./ui.js";

const DAY = 86400000;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
export const MORNING_AFTER_DAYS = 7;

/** before | today | morning | after, from where the night is kept and today's date. */
export function nightMoment(found, today) {
  if (!found) return null;
  const c = found.c, end = c.endDate || c.date;
  if (found.kind === "archive") return "after";
  if (end < today) return "morning";
  if (c.date <= today && today <= end) return "today";
  return "before";
}

const RUN_ICON = { doors: "doors", support: "mic", main: "stage", break: "clock", end: "clock" };

function runningOrder(c) {
  const { rows, explanation, checked, sources, advertisedStart, timeZone } = scheduleRows(c);
  const label = (r) => r.kind === "doors" ? "Doors" : r.kind === "end" ? "End" : r.kind === "break" ? "Break" : artistLabel(r.label);
  const role = (r) => r.kind === "support" ? "Support" : r.kind === "main" ? (r.role.includes("SET") ? r.role.replace("MAIN ACT · ", "").toLowerCase().replace(/^set/, "Set") : "Headliner") : "";
  const time = (r) => !r.time ? `<dd class="is-unknown">time not announced</dd>`
    : `<dd>${esc(r.time)}${r.endTime ? `–${esc(r.endTime)}` : ""}${r.dayOffset || r.endDayOffset ? ` <small>+1 day</small>` : ""}${r.expected ? ` <small>expected</small>` : ""}</dd>`;
  return `<dl class="ix-run ink-run">${rows.map((r) => `<div class="ix-run__row${r.kind === "main" ? " ix-run__row--head" : ""}" data-kind="${r.kind}">${icon(RUN_ICON[r.kind] || "clock")}<dt>${esc(label(r))}${role(r) ? ` <small>${esc(role(r))}</small>` : ""}</dt>${time(r)}</div>`).join("")}</dl>
    ${advertisedStart ? `<p class="ink-legend">Published show start: ${esc(advertisedStart)}. Separate act times have not been confirmed.</p>` : ""}
    <details class="ink-details"><summary>${esc(checked)}</summary>
      <p>${esc(explanation)} All times are local to the venue (${esc(timeZone)}).</p>
      ${sources.length ? `<ul class="ink-plain-list">${sources.map((x) => { let host = ""; try { host = new URL(x.url).hostname; } catch { /* ignore */ } return `<li><a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.label || host)}</a>${x.kind === "official" ? " · official" : " · secondary"}</li>`; }).join("")}</ul>` : ""}
    </details>`;
}

export function renderNightPage(id, ctx, nav) {
  const doc = document;
  const found = ctx.findNight(id);
  if (!found) return notFound(doc, nav);
  let c = found.c;
  const today = ctx.today();
  const moment = nightMoment(found, today);
  const title = c.isFestival && c.festivalName ? c.festivalName : ctx.displayArtist(c);
  const days = daysBetween(today, c.date);
  const kicker = moment === "today" ? "Tonight" : moment === "before" ? (days === 1 ? "Tomorrow" : `In ${days} days`)
    : moment === "morning" ? "The morning after" : daysBetween(c.date, today) <= MORNING_AFTER_DAYS ? "The morning after" : "Your night";
  const disposers = [];

  const page = node(doc, `<article class="ink-page ink-night ink-night--${moment}" aria-labelledby="ink-night-title">
    ${pageBar("Night")}
    <header class="ix-plate ix-plate--tall ink-night__plate">
      ${landscapeArt(true)}
      <span class="ix-kicker">${esc(kicker)}</span>
      <h1 class="ix-title ink-night__title" id="ink-night-title" tabindex="-1" data-ink-focus>${esc(title)}</h1>
      <p class="ix-subtitle">${venueKey(c) ? `<a class="ink-plate-link" ${routeAttrs("venue", venueKey(c))}>${esc(c.venue)}</a>` : esc(c.venue || "")}${c.city ? `, ${esc(c.city)}` : ""}</p>
      <p class="ix-meta ink-night__date">${esc(longDate(c.date))}${c.isFestival && c.endDate && c.endDate !== c.date ? ` → ${esc(longDate(c.endDate))}` : ""}</p>
      <p class="ix-meta ink-night__live" role="timer" aria-live="off" hidden></p>
      <div class="ink-night__facts"></div>
    </header>
    <div class="ink-night__body"></div>
  </article>`);
  wireBar(page, nav);
  const body = page.querySelector(".ink-night__body");
  plateFacts(doc, page.querySelector(".ink-night__facts"), ctx.nightFacts?.(found.c) || {});
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;

  const playsOf = (name) => {
    if (!ts) return null;
    const s = seriesFor(ts, name);
    return s ? Object.entries(s.weeks).filter(([w]) => w < c.date).reduce((a, [, n]) => a + (Number(n) || 0), 0) : 0;
  };
  const seenBefore = (name) => ctx.archive().some((x) => x.date < c.date && (ctx.seenOf(x) || []).some((n) => artistKeys(n).some((k) => artistKeys(name).includes(k))));

  if (moment === "before" || moment === "today") {
    const planned = c;
    // ---- running order (announced times only; refresh as today's sheet does)
    const run = node(doc, `<section class="ink-section" aria-labelledby="ink-run-h">${sectionLabel("Running order", "ink-run-h")}<div class="ink-run-host"></div>
      <div class="ink-row"><button type="button" class="ix-btn ix-btn--quiet" data-refresh-schedule>Refresh times</button></div>
      <p class="ink-legend" data-refresh-status role="status" aria-live="polite"></p></section>`);
    const drawRun = () => { run.querySelector(".ink-run-host").innerHTML = runningOrder({ ...planned, artist: ctx.displayArtist(planned) }); };
    drawRun();
    disposers.push(attachScheduleRefresh(run, planned, (fresh) => { Object.assign(planned, fresh); drawRun(); }));
    ctx.refreshSchedule(planned).then(() => { if (run.isConnected) drawRun(); }).catch(() => {});
    body.append(run);

    // A live line on the day itself, every 30 s while the page is visible.
    if (moment === "today") {
      const live = page.querySelector(".ink-night__live");
      const tick = () => {
        if (!live.isConnected || doc.hidden) return;
        const text = scheduleCountdown(planned);
        live.textContent = text ? text.toLowerCase().replace(/^\w/, (m) => m.toUpperCase()) : "";
        live.hidden = !text;
      };
      tick();
      const timer = setInterval(tick, 30_000);
      const vis = () => tick();
      doc.addEventListener("visibilitychange", vis);
      disposers.push(() => { clearInterval(timer); doc.removeEventListener("visibilitychange", vis); });
    }

    // ---- support: first time only if not in the Archive; "worth arriving early" only with real plays
    const support = (planned.supportingArtists || []).filter(Boolean);
    if (support.length) {
      const s = node(doc, `<section class="ink-section" aria-labelledby="ink-sup-h">${sectionLabel("Support", "ink-sup-h")}<ul class="ink-people"></ul></section>`);
      const ul = s.querySelector(".ink-people");
      for (const name of support) {
        const plays = playsOf(name);
        const notes = [];
        if (!seenBefore(name)) notes.push("First time seeing them");
        if (plays > 0) notes.push(`Worth arriving early · you've played them ${plural(plays, "time")}`);
        ul.append(node(doc, `<li><a class="ink-person" href="#/artist/${encodeURIComponent(artistKeys(name)[0])}" data-artist="${esc(artistKeys(name)[0])}"><span class="ink-person__name">${esc(artistLabel(name))}</span>${notes.length ? `<span class="ink-person__why">${esc(notes.join(" · "))}</span>` : ""}${icon("chevron")}</a></li>`));
      }
      body.append(s);
    }

    // ---- warm-up: the existing likely setlist and one-tap playlist
    const warm = node(doc, `<section class="ink-section" aria-labelledby="ink-warm-h">${sectionLabel("Warm-up", "ink-warm-h")}<div class="ink-legacy"></div></section>`);
    ctx.mount.warmup(warm.querySelector(".ink-legacy"), planned);
    body.append(warm);

    // ---- your history with the headliner
    body.append(historyBlock(doc, ctx, planned, playsOf, listening));

    // ---- tickets and practical details (the existing modules)
    const tix = node(doc, `<section class="ink-section" aria-labelledby="ink-tix-h">${sectionLabel("Tickets and practical", "ink-tix-h")}<div class="ink-legacy ink-practical"></div><div class="ink-legacy ink-swap"></div></section>`);
    ctx.mount.practical(tix.querySelector(".ink-practical"), planned, tix.querySelector(".ink-swap"));
    body.append(tix);

    if (moment === "today") body.append(node(doc, `<blockquote class="ix-quote ink-night__close">Close your phone.<span class="ix-quote__next">Remember the night.</span></blockquote>`));

    if (ctx.mount.share && planned.date >= today) {
      // Next to the work-day badge, so the plate keeps its height.
      const share = node(doc, `<span class="ink-night__share"></span>`);
      ctx.mount.share(share, planned);
      const facts = page.querySelector(".ink-night__facts");
      facts.append(share);
      facts.hidden = false;
    }
    body.append(changeOfPlan(doc, ctx, planned, nav));
  }

  if (moment === "morning") {
    const s = node(doc, `<section class="ink-section ink-morning" aria-labelledby="ink-was-h">${sectionLabel("Were you there?", "ink-was-h")}
      <div class="ink-row"><button type="button" class="ix-btn ix-btn--solid" data-went>I was there</button><button type="button" class="ix-btn" data-missed>I didn't go</button></div>
      <p class="ink-legend" role="status" aria-live="polite"></p></section>`);
    const status = s.querySelector("[role=status]");
    const buttons = [...s.querySelectorAll("button")];
    const answer = async (went) => {
      if (!ctx.write.canWrite()) { status.textContent = "Connect GitHub in Settings to save your nights."; ctx.write.connect(); return; }
      buttons.forEach((b) => { b.disabled = true; });
      status.textContent = went ? "Adding the night to your Archive…" : "Removing it from your list…";
      try {
        if (went) {
          const rec = await ctx.write.attended(c);
          nav.replace({ kind: "night", id: rec?.id || c.id });
        } else {
          await ctx.write.notAttended(c);
          status.textContent = "Removed from your list. Nothing else changed.";
        }
      } catch (err) {
        status.textContent = `${err.message}. Still in your list, nothing lost.`;
        buttons.forEach((b) => { b.disabled = false; });
      }
    };
    s.querySelector("[data-went]").addEventListener("click", () => answer(true));
    s.querySelector("[data-missed]").addEventListener("click", () => answer(false));
    body.append(s);
    // In place of the mock-up's seismograph: what the night was meant to be.
    const run = node(doc, `<section class="ink-section">${sectionLabel("The running order")}<div></div></section>`);
    run.querySelector("div").innerHTML = runningOrder({ ...c, artist: ctx.displayArtist(c) });
    body.append(run);
  }

  if (moment === "after") {
    body.append(yourNight(doc, ctx, () => c, (next) => { c = next; }, today));
    // The setlists redraw in place after the owner edits one.
    const lists = node(doc, `<div class="ink-setlists"></div>`);
    const drawLists = () => lists.replaceChildren(...setlistSections(doc, ctx, c, today, ts, drawLists));
    drawLists();
    body.append(lists);
    const echo = echoSection(doc, ctx, c, ts, listening, today);
    if (echo) body.append(echo);
    body.append(whoYouSaw(doc, ctx, found.c));
    body.append(node(doc, `<section class="ink-section" aria-labelledby="ink-thread-h">${sectionLabel("Follow the thread", "ink-thread-h")}<ul class="ink-related">
      ${venueKey(c) ? `<li><a class="ink-related__door" ${routeAttrs("venue", venueKey(c))}><span class="ink-related__name">${esc(venueKey(c))}</span><span class="ink-related__why">Every night at this venue</span>${icon("arrow")}</a></li>` : ""}
      <li><a class="ink-related__door" ${routeAttrs("time", c.date)}><span class="ink-related__name">That week</span><span class="ink-related__why">What you played around the night, and its chapter</span>${icon("arrow")}</a></li>
      <li><a class="ink-related__door" ${routeAttrs("year", c.date.slice(0, 4))}><span class="ink-related__name">${esc(c.date.slice(0, 4))}</span><span class="ink-related__why">The year in record and live</span>${icon("arrow")}</a></li>
    </ul></section>`));
    body.append(editNight(doc, ctx, found.c, nav));
  }

  wireDoors(page, nav.open);

  return { node: page, title, fold: { closed: ["Edit this night", "Change of plan", "Warm-up", "The Echo", "Follow the thread"] },
    dispose() { for (const d of disposers) { try { d?.(); } catch { /* ignore */ } } } };
}

function notFound(doc, nav) {
  const page = node(doc, `<article class="ink-page" aria-labelledby="ink-nf">${pageBar("Night")}
    <div class="ink-section"><h1 class="ix-title" id="ink-nf" tabindex="-1" data-ink-focus>Night not found</h1>
    <p class="ix-faint">This night is not in your lists or your Archive.</p></div></article>`);
  wireBar(page, nav);
  return { node: page, title: "Night" };
}

function historyBlock(doc, ctx, c, playsOf, listening) {
  const head = c.isFestival ? null : c.artist;
  const s = node(doc, `<section class="ink-section" aria-labelledby="ink-hist-h">${sectionLabel("Your history", "ink-hist-h")}</section>`);
  if (!head) { s.append(node(doc, `<p class="ix-faint">A festival: every act on the bill has its own page.</p>`)); return s; }
  const key = artistKeys(head)[0];
  const before = ctx.archive().filter((x) => x.date < c.date && (ctx.seenOf(x) || []).some((n) => artistKeys(n).includes(key)));
  const plays = playsOf(head);
  const lines = [];
  lines.push(before.length ? `You've seen ${esc(ctx.displayArtist(c))} ${plural(before.length, "time")}, first on ${esc(dayMonthYear(before[0].date))}.` : `The first time you'll see ${esc(ctx.displayArtist(c))} live.`);
  if (plays != null) lines.push(plays ? `${plural(plays, "play")} recorded before this night.` : "No plays recorded before this night.");
  s.append(node(doc, `<div><p class="ix-lede">${lines.join(" ")}</p>${plays == null ? `<p class="ix-faint ink-note">${esc(listeningNote(listening.state))}</p>` : ""}
    <a class="ink-door" href="#/artist/${encodeURIComponent(key)}" data-artist="${esc(key)}">Artist Journey ${icon("arrow")}</a></div>`));
  return s;
}

// ---- after: your rating, line and photo
function yourNight(doc, ctx, get, set, today) {
  const c = get();
  const recent = daysBetween(c.date, today) <= MORNING_AFTER_DAYS;
  const s = node(doc, `<section class="ink-section ink-yours" aria-labelledby="ink-yours-h">${sectionLabel(recent ? "The morning after" : "Your night", "ink-yours-h")}
    <div class="ink-yours__rate"><span class="ix-label ix-label--bare" id="ink-rate-l">Rating <i>(optional)</i></span>
      <div class="ix-rating" role="group" aria-labelledby="ink-rate-l">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="ix-icon-btn" data-rate="${n}" aria-label="${n} of 5" aria-pressed="${(c.rating || 0) >= n}">${icon("star")}</button>`).join("")}</div></div>
    <form class="ink-yours__note"><label class="ix-label ix-label--bare" for="ink-note-in">Note</label>
      <textarea id="ink-note-in" class="ink-input ink-note-field" rows="3" autocomplete="off" placeholder="What do you remember?"></textarea>
      <div class="ink-row"><button type="submit" class="ix-btn ix-btn--accent">Save</button></div></form>
    <div class="ink-yours__photo"><span class="ix-label ix-label--bare">Photo <i>(optional)</i></span>
      <figure class="ink-photo" hidden><img alt="Your photo of the night" decoding="async"></figure>
      <label class="ix-btn ink-photo__pick">${icon("plus")} <span>Add a photo</span><input type="file" accept="image/*" hidden></label></div>
    <p class="ink-legend" role="status" aria-live="polite"></p>
    ${recent ? `<p class="ink-legend">The setlist fills in by itself once it is published.</p>` : ""}
  </section>`);
  const status = s.querySelector("[role=status]");
  const input = s.querySelector("#ink-note-in");
  input.value = c.notes || "";
  const fig = s.querySelector(".ink-photo"), img = fig.querySelector("img");
  const showPhoto = (src) => { if (!src) return; img.src = src; fig.hidden = false; s.querySelector(".ink-photo__pick span").textContent = "Replace the photo"; };
  showPhoto(c.nightPhoto);
  const guard = () => { if (ctx.write.canWrite()) return true; status.textContent = "Connect GitHub in Settings to save this."; ctx.write.connect(); return false; };
  const say = (t) => { status.textContent = t; };

  s.querySelector(".ix-rating").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-rate]");
    if (!b || !guard()) return;
    const n = Number(b.dataset.rate);
    const next = get().rating === n ? null : n;   // tapping the current rating clears it
    const paint = (v) => s.querySelectorAll("[data-rate]").forEach((x) => x.setAttribute("aria-pressed", String((v || 0) >= Number(x.dataset.rate))));
    paint(next);
    say("Saving…");
    try { set({ ...get(), ...(await ctx.write.rating(get(), next)) }); say(next ? `Rated ${next} of 5.` : "Rating cleared."); }
    catch (err) { paint(get().rating); say(`${err.message}. Nothing changed.`); }
  });
  s.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!guard()) return;
    const text = input.value.trim();
    say("Saving…");
    try { set({ ...get(), ...(await ctx.write.note(get(), text)) }); say(text ? "Saved." : "Note removed."); }
    catch (err) { say(`${err.message}. Your note is still here; try again.`); }
  });
  s.querySelector("input[type=file]").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !guard()) return;
    say("Preparing the photo…");
    try {
      const { row, preview } = await ctx.write.nightPhoto(get(), file, say);
      set({ ...get(), ...row });
      showPhoto(preview);
      say("Photo saved. It can take a minute before it shows on other devices.");
    } catch (err) { say(`${err.message}. Nothing changed.`); }
  });
  return s;
}

// ---- after: the Setlist You Lived
function setlistSections(doc, ctx, c, today, ts, redraw = () => {}) {
  const seen = ctx.seenOf(c) || [];
  const keyOf = (n) => artistKeys(n)[0];
  const results = trustedSetlists(ctx.setlist(c.id), c, seen, keyOf);
  const editable = typeof ctx.write?.setlist === "function";
  // Artists you saw with no setlist yet: the owner can write theirs.
  const have = new Set(results.map((r) => keyOf(r.artist)));
  const missing = [...new Map(seen.filter((n) => n && !have.has(keyOf(n))).map((n) => [keyOf(n), n])).values()];
  const addSection = () => {
    if (!editable || !missing.length) return null;
    const s = node(doc, `<section class="ink-section ink-setedit-add">
      ${results.length ? "" : sectionLabel("The Setlist You Lived")}
      ${results.length ? "" : `<p class="ix-faint">${daysBetween(c.date, today) > MORNING_AFTER_DAYS ? "No setlist was found for this night." : "No setlist yet. It fills in by itself once it is published."} You can write it yourself.</p>`}
      <div class="ink-row"></div></section>`);
    for (const name of missing) {
      const btn = node(doc, `<button type="button" class="ix-btn ix-btn--quiet">Add the setlist${seen.length > 1 ? ` · ${esc(name)}` : ""}</button>`);
      btn.addEventListener("click", () => s.replaceWith(setlistEditor(doc, ctx, c, name, null, redraw)));
      s.querySelector(".ink-row").append(btn);
    }
    return s;
  };
  if (!results.length) {
    const add = addSection();
    if (add) return [add];
    if (daysBetween(c.date, today) > MORNING_AFTER_DAYS) return [];
    return [node(doc, `<section class="ink-section">${sectionLabel("The Setlist You Lived")}<p class="ix-faint">No setlist yet. It fills in by itself once it is published.</p></section>`)];
  }
  const sections = results.map((r) => {
    const credits = livedSongCredits(r);
    const songs = credits.map((credit) => credit.song);
    const reference = r.matchType === "similar-show" || r.matchType === "tour-reference";
    const s = node(doc, `<section class="ink-section ink-lived" aria-label="The Setlist You Lived${results.length > 1 ? `: ${esc(r.artist)}` : ""}">
      ${sectionLabel(reference ? "Likely setlist" : "The Setlist You Lived")}
      ${results.length > 1 || reference ? `<p class="ix-meta">${esc(r.artist)}${reference ? " · a reference from another show, not your night's confirmed setlist" : ""}</p>` : ""}
      ${reference ? referenceNote(r) : r.matchType === "unverified" ? `<p class="ix-faint">Saved setlist, not yet confirmed for this night.</p>` : isManual(r) ? `<p class="ix-faint">Edited by you.</p>` : ""}
      <div class="ix-strip ink-lived__strip" hidden><span><span class="ix-strip__title">Your history</span><span class="ix-strip__detail"></span></span></div>
      <ol class="ink-setlist"></ol>
      <p class="ink-legend ink-lived__legend"></p>
      <div class="ink-row ink-lived__actions"></div>
    </section>`);
    const draw = (reading, rowReadings) => {
      const marks = reference ? livedMarks(songs, null) : livedMarks(songs, reading, rowReadings);
      const ol = s.querySelector(".ink-setlist");
      ol.replaceChildren();
      let i = 0;
      for (const set of r.sets) {
        if (r.sets.length > 1 || /encore/i.test(set.name)) ol.append(node(doc, `<li class="ink-setlist__set" aria-hidden="true">${esc(set.name)}</li>`));
        for (const song of (set.songs || []).filter(Boolean)) {
          const credit = credits[i];
          const m = marks.rows[i++] || {};
          const mark = m.mark === "before" ? `<span class="ink-mark ink-mark--before" title="You'd played it before">●<span class="ink-sr">You'd played it before</span></span>`
            : m.mark === "none-before" ? `<span class="ink-mark ink-mark--none" title="No earlier plays recorded">○<span class="ink-sr">No earlier plays recorded</span></span>` : `<span class="ink-mark" aria-hidden="true"></span>`;
          const details = [credit.original ? `Original by ${credit.artist}` : "", marks.available ? livedCounts(m) : ""].filter(Boolean).join(" · ");
          const li = node(doc, `<li class="ink-setlist__song">${mark}<span class="ink-setlist__text"><span class="ink-setlist__name">${esc(song)}</span>${details ? `<span class="ink-setlist__counts">${esc(details)}</span>` : ""}</span>${m.moreSince ? `<span class="ink-mark ink-mark--more" title="Played more since">↑<span class="ink-sr">Played more since</span></span>` : `<span></span>`}<a class="ink-setlist__go" ${routeAttrs("track", `${credit.artist}|${song}`)} aria-label="${esc(song)}: track journey">${icon("chevron")}</a></li>`);
          // The name plays the song; the arrow opens its Track Journey.
          ctx.playable(li.querySelector(".ink-setlist__name"), song, r.artist);
          ol.append(li);
        }
      }
      const strip = s.querySelector(".ink-lived__strip"), legend = s.querySelector(".ink-lived__legend");
      if (marks.available) {
        const sum = marks.summary;
        strip.hidden = false;
        strip.querySelector(".ix-strip__detail").textContent = livedSummary(sum);
        legend.textContent = "● recorded before · ○ verified no earlier plays · ↑ more plays in equal, covered weeks. — means unknown, not zero. Counts exclude the concert week and may be incomplete. Cover history uses the credited original artist; recordings by the performer are not added.";
      } else {
        strip.hidden = true;
        legend.textContent = reference ? "Marks are only given for the confirmed setlist of your night." : "Marks for the songs you'd played before appear when your listening can be read from the Listening Vault.";
      }
    };
    draw(null);
    // The vault reading of this artist's songs around the night
    // (null when signed out or on error). Whether the history before the
    // night is complete is decided here, from the declared source spans.
    if (!reference && ts) {
      readLived(r, c.date, ts, ctx.tracksAround)
        .then(({ reading, rowReadings }) => draw(reading, rowReadings))
        .catch(() => {});
    }
    const actions = s.querySelector(".ink-lived__actions");
    let source = null;
    try { const u = new URL(r.sourceUrl); if (u.protocol === "https:" && ["setlist.fm", "www.setlist.fm"].includes(u.hostname)) source = u.href; } catch { /* ignore */ }
    if (source) actions.append(node(doc, `<a class="ix-btn ix-btn--quiet" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Source ${icon("arrow")}</a>`));
    if (songs.length) {
      const btn = node(doc, `<button type="button" class="ix-btn ix-btn--accent">Spotify playlist</button>`);
      const status = node(doc, `<p class="ink-legend" role="status" aria-live="polite"></p>`);
      btn.addEventListener("click", async () => {
        btn.disabled = true; status.textContent = "Creating Spotify playlist…";
        try { status.textContent = await ctx.playlist(r, c, reference); }
        catch (err) { status.textContent = err.message; }
        finally { btn.disabled = false; }
      });
      actions.append(btn);
      s.append(status);
    }
    if (editable) {
      const edit = node(doc, `<button type="button" class="ix-btn ix-btn--quiet">Edit setlist</button>`);
      edit.addEventListener("click", () => s.replaceWith(setlistEditor(doc, ctx, c, r.artist, r, redraw)));
      actions.append(edit);
    }
    return s;
  });
  const add = addSection();
  return add ? [...sections, add] : sections;
}

/**
 * The owner's editor for one artist's setlist: change, add, remove and
 * reorder songs, add an encore. Saved through the app's repository writer
 * (ctx.write.setlist); an edit can always be undone with "Restore".
 */
function setlistEditor(doc, ctx, c, artist, result, done) {
  let draft = draftFrom(result);
  const s = node(doc, `<section class="ink-section ink-setedit" aria-label="Edit the setlist: ${esc(artist)}">
    ${sectionLabel("Edit the setlist")}
    <p class="ix-meta">${esc(artist)}${result && isReference(result) ? " · starting from the likely setlist; saving makes it your night's setlist" : ""}</p>
    <div class="ink-setedit__sets"></div>
    <div class="ink-row"><button type="button" class="ix-btn ix-btn--quiet" data-encore>Add an encore</button></div>
    <p class="ink-legend" role="status" aria-live="polite"></p>
    <div class="ink-row ink-setedit__actions">
      <button type="button" class="ix-btn ix-btn--accent" data-save>Save setlist</button>
      <button type="button" class="ix-btn ix-btn--quiet" data-cancel>Cancel</button>
    </div>
  </section>`);
  const host = s.querySelector(".ink-setedit__sets"), status = s.querySelector('[role="status"]');
  const total = () => draft.reduce((n, set) => n + set.songs.length, 0);

  const draw = (focus) => {
    host.replaceChildren();
    draft.forEach((set, si) => {
      const block = node(doc, `<fieldset class="ink-setedit__set">
        <legend class="ink-sr">Part ${si + 1}</legend>
        <input class="ink-setedit__setname" value="${esc(set.name)}" maxlength="60" aria-label="Name of part ${si + 1}" autocomplete="off">
        <ol class="ink-setedit__songs"></ol>
        <div class="ink-setedit__add"><input class="ink-setedit__new" placeholder="Add a song" maxlength="200" aria-label="New song in ${esc(set.name)}" autocomplete="off" enterkeyhint="done"><button type="button" class="ix-btn ix-btn--quiet" data-add>Add</button></div>
      </fieldset>`);
      block.querySelector(".ink-setedit__setname").addEventListener("input", (e) => { draft[si].name = e.target.value; });
      const ol = block.querySelector("ol");
      set.songs.forEach((song, i) => {
        const first = si === 0 && i === 0, last = si === draft.length - 1 && i === set.songs.length - 1;
        const li = node(doc, `<li class="ink-setedit__song">
          <input value="${esc(song.name)}" maxlength="200" aria-label="Song ${i + 1} of ${esc(set.name)}" autocomplete="off">
          <button type="button" class="ink-setedit__tool" data-up aria-label="Move ${esc(song.name)} up"${first ? " disabled" : ""}>↑</button>
          <button type="button" class="ink-setedit__tool" data-down aria-label="Move ${esc(song.name)} down"${last ? " disabled" : ""}>↓</button>
          <button type="button" class="ink-setedit__tool" data-remove aria-label="Remove ${esc(song.name)}">×</button>
        </li>`);
        li.querySelector("input").addEventListener("input", (e) => { draft[si].songs[i].name = e.target.value; });
        const move = (dir) => {
          draft = moveSong(draft, si, i, dir);
          const ti = draft.findIndex((x) => x.songs.includes(song));
          draw({ set: ti, song: draft[ti].songs.indexOf(song), tool: dir < 0 ? "up" : "down" });
        };
        li.querySelector("[data-up]").addEventListener("click", () => move(-1));
        li.querySelector("[data-down]").addEventListener("click", () => move(1));
        li.querySelector("[data-remove]").addEventListener("click", () => {
          draft[si].songs.splice(i, 1);
          status.textContent = `Removed ${song.name}.`;
          draw({ set: si, add: true });
        });
        ol.append(li);
      });
      const input = block.querySelector(".ink-setedit__new");
      const add = () => {
        const name = input.value.trim();
        if (!name) return;
        if (total() >= MAX_SONGS) { status.textContent = `A setlist holds at most ${MAX_SONGS} songs.`; return; }
        draft[si].songs.push({ name, cover: null });
        status.textContent = `Added ${name}.`;
        draw({ set: si, add: true });
      };
      block.querySelector("[data-add]").addEventListener("click", add);
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
      host.append(block);
    });
    if (!focus) return;
    const block = host.querySelectorAll(".ink-setedit__set")[focus.set];
    const target = focus.add ? block?.querySelector(".ink-setedit__new")
      : block?.querySelectorAll(".ink-setedit__song")[focus.song]?.querySelector(`[data-${focus.tool}]:not(:disabled)`)
        || block?.querySelectorAll(".ink-setedit__song")[focus.song]?.querySelector("input");
    target?.focus();
  };
  draw();

  const encore = s.querySelector("[data-encore]");
  encore.addEventListener("click", () => {
    draft.push({ name: draft.some((set) => /encore/i.test(set.name)) ? `Encore ${draft.filter((set) => /encore/i.test(set.name)).length + 1}` : "Encore", songs: [] });
    draw({ set: draft.length - 1, add: true });
  });

  const actions = s.querySelector(".ink-setedit__actions");
  const save = s.querySelector("[data-save]");
  const busy = (on) => s.querySelectorAll("button, input").forEach((x) => { x.disabled = on; });
  save.addEventListener("click", async () => {
    if (!ctx.write.canWrite()) { status.textContent = "Connect GitHub in Settings to save the setlist."; ctx.write.connect(); return; }
    if (!setsFromDraft(draft)) { status.textContent = "Add at least one song."; return; }
    busy(true); status.textContent = "Saving…";
    try { await ctx.write.setlist(c, artist, draft); done(); }
    catch (err) { status.textContent = err.message; busy(false); draw(); }
  });
  s.querySelector("[data-cancel]").addEventListener("click", () => done());
  if (result && isManual(result) && typeof ctx.write.restoreSetlist === "function") {
    const restore = node(doc, `<button type="button" class="ix-btn ix-btn--quiet">${result.manual?.original ? "Restore the found setlist" : "Remove my setlist"}</button>`);
    let armed = false;
    restore.addEventListener("click", async () => {
      if (!armed) { armed = true; status.textContent = result.manual?.original ? "Tap again: your edit is replaced by the setlist that was found." : "Tap again: the setlist you wrote is removed."; return; }
      if (!ctx.write.canWrite()) { status.textContent = "Connect GitHub in Settings to save the setlist."; ctx.write.connect(); return; }
      busy(true); status.textContent = "Saving…";
      try { await ctx.write.restoreSetlist(c, artist); done(); }
      catch (err) { status.textContent = err.message; busy(false); draw(); }
    });
    actions.append(restore);
  }
  return s;
}

// ---- after: the Echo of each artist you saw
function echoSection(doc, ctx, c, ts, listening, today) {
  const seen = ctx.seenOf(c) || [];
  if (!seen.length) return null;
  const s = node(doc, `<section class="ink-section" aria-labelledby="ink-necho-h">${sectionLabel("The Echo", "ink-necho-h")}</section>`);
  if (!ts) { s.append(node(doc, `<p class="ix-faint ink-note">${esc(listeningNote(listening.state))}</p>`)); return s; }
  let any = false;
  const pending = [];
  const quiet = [], unknown = [];
  for (const name of seen) {
    const role = !c.isFestival && artistKeys(c.artist).some((k) => artistKeys(name).includes(k)) ? "headliner"
      : (c.supportingArtists || []).some((n) => artistKeys(n).some((k) => artistKeys(name).includes(k))) ? "support" : "festival";
    const e = echoFor(ts, seriesFor(ts, name), c.date, { today, role });
    if (e.state === "pending") { pending.push(e); continue; }
    if (e.state === "ready" && e.quiet) { quiet.push(artistLabel(name)); continue; }
    if (!echoVisible(e)) { unknown.push(artistLabel(name)); continue; }
    any = true;
    const item = node(doc, `<div class="ink-echo-item"><p class="ink-echo-item__head"><a href="#/artist/${encodeURIComponent(artistKeys(name)[0])}" data-artist="${esc(artistKeys(name)[0])}">${esc(artistLabel(name))}</a>
      <span class="ix-chip ink-echo-item__cat">${esc(echoLabel(e))}${e.provisional ? " · so far" : ""}</span></p></div>`);
    item.append(renderEcho(doc, e, { label: name, compact: seen.length > 2 }));
    item.append(node(doc, `<p class="ix-lede ink-echo-item__line">${esc(echoSentence(e))}</p>`));
    s.append(item);
  }
  if (any) s.append(node(doc, `<p class="ink-legend">${esc(ECHO_LEGEND)}</p>`));
  if (any && quiet.length) s.append(node(doc, `<p class="ix-faint ink-note">No Echo for ${esc(quiet.join(", "))}: no plays in the weeks around the night.</p>`));
  if (any && unknown.length) s.append(node(doc, `<p class="ix-faint ink-note">No Echo for ${esc(unknown.join(", "))}: your listening record around the night is incomplete.</p>`));
  if (!any) {
    if (quiet.length || unknown.length) {
      if (quiet.length) s.append(node(doc, `<p class="ix-faint ink-note">No Echo for ${esc(quiet.join(", "))}: no plays in the weeks around the night.</p>`));
      if (unknown.length) s.append(node(doc, `<p class="ix-faint ink-note">No Echo for ${esc(unknown.join(", "))}: your listening record around the night is incomplete.</p>`));
      if (pending.length) s.append(node(doc, `<p class="ix-faint">The Echo appears from ${esc(dayMonthYear(pending[0].readyFrom))}, two weeks after the night, comparing the same number of weeks before and after.</p>`));
    } else if (pending.length) s.append(node(doc, `<p class="ix-faint">The Echo appears from ${esc(dayMonthYear(pending[0].readyFrom))}, two weeks after the night, comparing the same number of weeks before and after.</p>`));
    else return null;
  }
  return s;
}

// ---- after: who you saw, and the lineup to correct it (the classic picker)
function whoYouSaw(doc, ctx, c) {
  const s = node(doc, `<section class="ink-section" aria-labelledby="ink-who-h">${sectionLabel("Who you saw", "ink-who-h")}<ul class="ink-people"></ul>
    <details class="ink-details ink-lineup"><summary>Correct the lineup</summary><div class="ink-legacy"></div><p class="status" role="status" aria-live="polite"></p></details></section>`);
  const ul = s.querySelector(".ink-people");
  const draw = () => {
    ul.replaceChildren();
    const seen = ctx.seenOf(c) || [];
    for (const name of seen) {
      const key = artistKeys(name)[0];
      ul.append(node(doc, `<li><a class="ink-person" href="#/artist/${encodeURIComponent(key)}" data-artist="${esc(key)}"><span class="ink-person__name">${esc(artistLabel(name))}</span>${icon("chevron")}</a></li>`));
    }
    if (!seen.length) ul.append(node(doc, `<li class="ix-faint">Not recorded yet.</li>`));
  };
  draw();
  const status = s.querySelector(".ink-lineup .status");
  if (ctx.mount.lineup) {
    ctx.mount.lineup(s.querySelector(".ink-lineup .ink-legacy"), status, c);
    // A saved change (or an added name) redraws the list above.
    new MutationObserver(draw).observe(status, { childList: true, characterData: true, subtree: true });
  } else s.querySelector(".ink-lineup").remove();
  return s;
}

// ---- the plate: what the classic sheet said under the date
function plateFacts(doc, host, f) {
  const lines = [];
  if (f.seen) lines.push(`<p class="ix-meta ink-night__seen">${f.seen}</p>`);
  if (f.partOf) lines.push(`<p class="ix-meta">Part of ${esc(f.partOf)}</p>`);
  if (f.workDay) lines.push(`<span class="ix-meta ink-night__work">${f.workDay}</span>`);
  if (f.tribute) lines.push(`<p class="ix-meta ink-night__tribute" role="note">Tribute billing: the original artist is not confirmed. Check the event before booking.</p>`);
  host.innerHTML = lines.join("");
  host.hidden = !lines.length;
}

// ---- before: "Not going after all"
function changeOfPlan(doc, ctx, planned, nav) {
  const s = node(doc, `<section class="ink-section ink-plan" aria-labelledby="ink-plan-h">${sectionLabel("Change of plan", "ink-plan-h")}
    <div class="ink-row"><button type="button" class="ix-btn">Not going after all</button></div>
    <p class="ink-legend" role="status" aria-live="polite"></p></section>`);
  const btn = s.querySelector("button"), status = s.querySelector("[role=status]");
  if (!ctx.write.unplan) { s.remove(); return s; }
  btn.addEventListener("click", async () => {
    if (!ctx.write.canWrite()) { status.textContent = "Connect GitHub in Settings to change your plans."; ctx.write.connect(); return; }
    btn.disabled = true; status.textContent = "Removing…";
    try { await ctx.write.unplan(planned); status.textContent = "Removed. It is back in Deciding."; nav.back(); }
    catch (err) { btn.disabled = false; status.textContent = `${err.message}. Still on your list, nothing lost.`; }
  });
  return s;
}

// ---- after: the listing photo, and removing the night
function editNight(doc, ctx, c, nav) {
  const s = node(doc, `<section class="ink-section ink-edit" aria-labelledby="ink-edit-h">${sectionLabel("Edit this night", "ink-edit-h")}
    <div class="ink-legacy">
      <span class="ix-label ix-label--bare">Photo of the listing</span>
      <div class="sheet-photo ink-edit__photo is-empty" role="img" aria-label="The photo of the listing"></div>
      <div class="ink-edit__fix"></div>
      <div class="ink-edit__remove"></div>
    </div></section>`);
  if (ctx.mount.photoFix) ctx.mount.photoFix(s.querySelector(".ink-edit__fix"), s.querySelector(".ink-edit__photo"), c);
  if (ctx.mount.removal) ctx.mount.removal(s.querySelector(".ink-edit__remove"), c, () => nav.back());
  return s;
}

// A likely setlist: which show it comes from, and why it stands in for yours.
function referenceNote(r) {
  const source = r.sourceEvent || {};
  const place = [source.date, source.venue, source.city].filter(Boolean).join(" · ");
  const partial = r.exactPartial;
  const noted = partial?.sets?.flatMap((set) => set.songs || []).filter(Boolean) || [];
  const similar = r.matchType === "similar-show";
  const summary = partial ? `Your night has only ${partial.songCount} song${partial.songCount === 1 ? "" : "s"} noted` : similar ? "A similar show on a nearby date" : "Another show of the same tour";
  return `<details class="ink-details"><summary>${esc(summary)}</summary>
    ${place ? `<p>${esc(place)}${source.tour ? `<br>Tour: ${esc(source.tour)}` : ""}</p>` : ""}
    ${partial ? `<p>Noted for your night: ${noted.map(esc).join(", ")}.</p>` : ""}
    <p>It is replaced when the setlist of your night is complete.</p></details>`;
}
