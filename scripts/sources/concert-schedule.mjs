import * as cheerio from "cheerio";
import { canonicalSupportName, splitSupportLabel, billingKey } from "../../js/artist-lineup.js";
import { extraVenue } from "./schedule-providers.mjs";
import { countryCode, countryZone } from "../../js/concert-countries.js";
import { localDate, validDate, venueInstant } from "../../js/concert-schedule.js";

export const normalize = s => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Confirmed spelling variants; never drop articles from arbitrary artist names.
const supportName = name => canonicalSupportName(name, null);
// Only venue-owned hosts may outrank secondary listings. Unknown venues stay TBA.
const VENUES = [
  ["Hall Of Fame", "hall-fame.nl", "/programma"], ["Paard", "paard.nl", "/agenda/"],
  ["TivoliVredenburg", "tivolivredenburg.nl", "/agenda/"], ["013", "013.nl", "/programma"],
  ["Paradiso", "paradiso.nl", "/programma"], ["Melkweg", "melkweg.nl", "/nl/agenda/"],
  ["Ziggo Dome", "ziggodome.nl", "/agenda"], ["Patronaat", "patronaat.nl", "/programma/"],
  ["Doornroosje", "doornroosje.nl", "/programma/"], ["AFAS Live", "afaslive.nl", "/agenda"],
  ["dB's", "dbstudio.nl", "/agenda/"], ["Vera", "vera-groningen.nl", "/events/"],
  ["Effenaar", "effenaar.nl", "/agenda"], ["Muziekgieterij", "muziekgieterij.nl", "/agenda/"],
  ["Baroeg", "baroeg.nl", "/agenda/"], ["Annabel", "annabel.nu", "/agenda/"],
  ["Botanique", "botanique.be", "/en/concerts"], ["Bibelot", "bibelot.net", "/programma/"],
  ["Grenswerk", "grenswerk.nl", "/agenda/"], ["Willemeen", "willemeen.nl", "/agenda/"],
];
const MONTHS = ["januari|january|jan", "februari|february|feb", "maart|march|mrt|mar", "april|apr", "mei|may", "juni|june|jun", "juli|july|jul", "augustus|august|aug", "september|sep|sept", "oktober|october|okt|oct", "november|nov", "december|dec"];
const timePattern = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g;
const times = text => [...String(text).matchAll(timePattern)].map(m => `${m[1].padStart(2,"0")}:${m[2]}`);
export const matchName = (text, name) => (` ${normalize(text)} `).includes(` ${normalize(name)} `);
export function venueConfig(c) {
  const code = countryCode(c.country);
  const entry = VENUES.find(([name]) => normalize(name) === normalize(c.venue)) || extraVenue(c);
  return entry && (!code || code === (entry[1].endsWith(".be") ? "BE" : "NL")) ? entry : undefined;
}
export function zoneFor(c) { return countryCode(c.country) ? countryZone(c.country) : "Europe/Amsterdam"; }
function wallTime(value, c) {
  if (!zoneFor(c)) return null;
  const v = String(value || "").replace(/^(\d{4}-\d{2}-\d{2}) /,"$1T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) {
    if (/(Z|[+-]\d{2}:\d{2})$/i.test(v)) {
      const parsed = Date.parse(v); if (!Number.isFinite(parsed)) return null;
      return {date:localDate(parsed,zoneFor(c)),time:new Intl.DateTimeFormat("en-GB",{timeZone:zoneFor(c),hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(parsed)};
    }
    return {date:v.slice(0,10),time:v.slice(11,16)};
  }
  return null;
}
export function allowedURL(value, hosts) {
  try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && hosts.some(h => u.hostname === h || u.hostname === `www.${h}`) ? u.href : null; } catch { return null; }
}

function dateMatches(text, date) {
  if (!validDate(date)) return false;
  if (String(text).includes(date)) return true;
  const [y,m,d] = date.split("-").map(Number);
  const t = normalize(text);
  return new RegExp(`\\b0?${d} (${MONTHS[m-1]}) ${y}\\b`).test(t) || new RegExp(`\\b(${MONTHS[m-1]}) 0?${d} ${y}\\b`).test(t);
}

export function parseSchedule(html, concert, url, kind = "official", checkedAt = new Date().toISOString()) {
  const $ = cheerio.load(html);
  const dbstudio = new URL(url).hostname.replace(/^www\./, "") === "dbstudio.nl"
    && /^\/event\/[^/]+\/?$/.test(new URL(url).pathname);
  const dbTitle = dbstudio ? ($('meta[property="og:title"]').attr("content")
    || $("title").text().replace(/\s+[–—-]\s+dB[’']s Studio\s*$/i, "")) : "";
  // dB's metadata has adjacent strong/span elements with no whitespace.
  // Preserve field boundaries for dates and labelled times.
  if (dbstudio) $("main .dbstudio-event-meta > div > strong").after(" ");
  const events = [];
  function collect(value) {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!value || typeof value !== "object") return;
    if ([value["@type"]].flat().some(t => /^(MusicEvent|Event|TheaterEvent)$/.test(t))) events.push(value);
    if (value["@graph"]) collect(value["@graph"]);
  }
  $('script[type="application/ld+json"]').each((_, n) => { try { collect(JSON.parse($(n).text())); } catch {} });
  const sameDate = events.filter(e => wallTime(e.startDate,concert)?.date === concert.date);
  // dB's emits "Organization" as a placeholder performer.
  // Real performer names must still match.
  const performers = e => [e.performer].flat().filter(Boolean)
    .filter(p => !(dbstudio && p === "Organization"))
    .map(p => typeof p === "string" ? p : p.name).filter(Boolean);
  const matching = sameDate.filter(e => (!e.location?.address?.addressCountry || !countryCode(concert.country) || countryCode(e.location.address.addressCountry) === countryCode(concert.country)) && matchName(e.name, concert.artist) && (!performers(e).length || performers(e).some(n => matchName(n,concert.artist))));
  if (events.some(e => matchName(e.name,concert.artist) && wallTime(e.startDate,concert)) && !matching.length) return null;
  // A play or show title can equal a band name without being that performer.
  if (sameDate.some(e => matchName(e.name,concert.artist)) && !matching.length) return null;
  if (sameDate.some(e => [e["@type"]].flat().includes("TheaterEvent") && !performers(e).some(n => matchName(n,concert.artist)))) return null;
  const paradiso = new URL(url).hostname.replace(/^www\./, "") === "paradiso.nl";
  // Event identity must come from this page's structured event, not links to
  // other nights in the description or the site's embedded programme.
  if (paradiso && (!/^\/(?:nl\/|en\/)?(?:programma|program)\/[^/]+\/\d+\/?$/.test(new URL(url).pathname) || !matching.length)) return null;
  $("script,style,nav,footer,aside,[hidden],.w-condition-invisible,[class*='related'],[class*='recommend']").remove();
  const root = $("main").first().length ? $("main").first() : $("body");
  const heading = root.find("h1").map((_,n)=>$(n).text()).get().join(" ") + " " + $("title").text();
  const text = root.find("h1,h2,h3,p,div,span,time,dt,dd,li").map((_,n)=>$(n).text()).get().join(" ").replace(/\s+/g, " ");
  // Hall of Fame puts the full year in its single-event payload rather than the visible date.
  const dates = root.find("[datetime]").map((_, n) => $(n).attr("datetime")).get().join(" ");
  const hallDate = new URL(url).hostname.replace(/^www\./, "") === "hall-fame.nl" && /\/programma\/[^/?]+-\d+/.test(new URL(url).pathname) && html.includes(`"${concert.date}T`);
  const dateLabels = root.find("time,p,span,div,li,dd").map((_,n)=>{
    const label=$(n).text().replace(/\s+/g," ").trim();
    return label.length <= 80 ? label : "";
  }).get().join(" ");
  if (!matching.length && !(matchName(heading, concert.artist) && (dateMatches(dateLabels + " " + dates, concert.date) || hallDate))) return null;
  const source = { url, kind, label: new URL(url).hostname.replace(/^www\./,""), checkedAt };
  const values = new Map(), conflicts = new Set();
  let fullTimetable = false;
  const supportNames = [...new Set((concert.supportingArtists || []).filter(Boolean).map(supportName))];
  // dB's publishes its billing in og:title rather than an h1.
  if (dbstudio && matchName(dbTitle.split(/\s+\+\s+/)[0], concert.artist)) {
    for (const name of dbTitle.split(/\s+\+\s+/).slice(1).map(s => s.trim())) {
      if (/^[\p{L}\p{N} '&.()–-]{2,70}$/u.test(name)
        && !matchName(name, concert.artist)) supportNames.push(name);
    }
  }
  // Plus-billed names directly beside the event heading are support acts.
  root.find("h1").first().parent().children("ul").children("li").each((_, n) => {
    const label = $(n).text().trim();
    const classes = $(n).attr("class") || "";
    const plus = /^\+\s*/.test(label) ||
      (classes.includes("content-") && classes.includes("+"));
    const name = label.replace(/^\+\s*/, "").trim();
    if (plus && /^[\p{L}\p{N} '&+.-]{2,70}$/u.test(name)
      && !matchName(name, concert.artist) && !times(name).length) {
      supportNames.push(supportName(name));
    }
  });
  root.find("h2,h3,h4,p").each((_, n) => {
    const s = $(n).text().trim(), m = s.match(/(?:special guest|support(?: act)?|voorprogramma)\s*:\s*([\p{L}\p{N} '&+.-]{2,70})$/iu);
    if (m && !matchName(m[1], concert.artist) && !times(m[1]).length) supportNames.push(supportName(m[1].trim()));
  });
  // Iduna publishes the billed supports in its event subtitle, not metadata.
  if (new URL(url).hostname.replace(/^www\./, "") === "iduna.nl") {
    root.find(".ct-text-block").each((_,n)=>{
      const line=$(n).text().replace(/\s+/g," ").trim();
      if (line.length > 150 || !/\s\+\s/.test(line)) return;
      for(const name of line.split(/\s+\+\s+/).slice(1)) {
        if (/^[\p{L}\p{N} '&.-]{2,70}$/u.test(name) && !matchName(name,concert.artist)) supportNames.push(name);
      }
    });
  }
  const venueHost = new URL(url).hostname.replace(/^www\./, "");
  const officialPatronaat = kind === "official" && venueHost === "patronaat.nl";
  const officialEffenaar = kind === "official" && venueHost === "effenaar.nl";
  const roleNames = [];
  const addRole = name => {
    name = String(name || "").trim();
    if (/^[\p{L}\p{N} '&+().–-]{2,90}$/u.test(name) && !times(name).length) {
      roleNames.push(name);
      supportNames.push(name);
    }
  };
  if (officialPatronaat) root.find(".event__support-act--info").each((_, n) => {
    if (/^support(?: act)?$/.test(normalize($(n).find("h3").first().text()))) {
      addRole($(n).find("h2").first().text());
    }
  });
  if (officialEffenaar) {
    const subtitle = root.find(".header-inner .header-subtitle").first().text();
    const billed = subtitle.match(/(?:^|\|)\s*\+\s*(.+)$/)?.[1];
    if (billed) for (const name of billed.split(/\s+\+\s+/)) addRole(name);
  }
  // Split only when the venue explicitly identifies the remaining acts as supports.
  const parts = concert.artist.split(/\s+\+\s+/);
  const mainName = parts.length > 1 && parts.slice(1).every(name =>
    roleNames.some(role => normalize(role) === normalize(name)))
    ? parts[0].trim() : concert.artist;
  const set = (key, name, time, evidence, endTime = null) => {
    if (conflicts.has(key)) return;
    const prior = values.get(key);
    if (prior && prior.time !== time) { values.delete(key); conflicts.add(key); return; }
    values.set(key, { name, time, dayOffset: 0, status: /verwacht|expected|ongeveer|estimated/i.test(evidence) ? "expected" : "confirmed", sourceUrl: url, sourceKind: kind, checkedAt, evidence: evidence.trim().slice(0,180) });
    if (key === "main" && endTime) set("end", "END", endTime, evidence);
  };
  const consume = (label, clock, evidence, namedTimetable = false) => {
    const ts = times(clock); if (!ts.length) return;
    // A role-labelled compound line is a bill, not an individual performance time.
    const split = splitSupportLabel(label);
    if (split.length > 1) {
      supportNames.push(...split.map(name => canonicalSupportName(name,concert)));
      return;
    }
    label = canonicalSupportName(label,concert);
    const namedSupport=label.match(/^(?:support act|voorprogramma|support)\s+(?:[:|–-]\s*)?(.+)$/i)?.[1]?.trim();
    if(namedSupport && normalize(namedSupport)!=="act"
      && /^[\p{L}\p{N} '&+.-]{2,70}$/u.test(namedSupport)
      && !matchName(namedSupport,concert.artist)) {
      label=canonicalSupportName(namedSupport,concert); supportNames.push(label);
    }
    const n = normalize(label);
    // Venue hospitality/opening rows are not performers. In particular, a café
    // opening before hall doors must never enter the support timeline and cause
    // the chronological validation to discard every confirmed show time.
    if (/^(cafe|café|bar|foyer|restaurant|kassa|box office)( open| opens| opening)?$/.test(n)) return;
    if (/^(doors?( open)?|deur(?:en)?( open)?|zaal open|hall open|opening doors)$/.test(n)) set("doors", "DOORS", ts[0], evidence);
    else if (/^(start|aanvang|show start|start show|aanvang show|start of event|start programma|programme start|program start|start programma|aanvang programma)$/.test(n)) set("start", "PROGRAMME START", ts[0], evidence);
    else if (/^(end|einde|eindtijd|expected end|verwacht einde|verwachte eindtijd|show ends?)$/.test(n)) set("end", "END", ts[0], evidence);
    else if (normalize(label) === normalize(mainName) || /^(main act|main programme|headliner|hoofdprogramma)$/.test(n)) set("main", mainName, ts[0], evidence, ts[1]);
    else {
      const known = supportNames.find(name => normalize(label) === normalize(name));
      if (known || /^(support( act)?|voorprogramma)$/.test(n)) set(`support:${normalize(known || supportNames[0] || label)}`, known || supportNames[0] || "SUPPORT", ts[0], evidence);
      // A named act in an explicit timetable is a support even when discovery omitted it.
      else if (namedTimetable && /^[\p{L}\p{N} '&+.-]{2,70}$/u.test(label.trim()) && !/start|aanvang|time|tijd|date|datum|price|prijs|tickets|bar|curfew|dj|afterparty/i.test(label)) set(`support:${normalize(label)}`, label.trim(), ts[0], evidence);
    }
  };
  // 013 publishes multiple sets of the same act in one Tijden/Times list.
  // Keep those explicit non-overlapping ranges together, rather than treating
  // their different starts as contradictory assertions of a single start.
  const setRows = [], breakRows = [], extraRows = [];
  if (kind === "official" && venueHost === "013.nl") {
    root.find(".ribbon_basic").each((_, n) => {
      if (!/^(tijden|times)$/.test(normalize($(n).text()))) return;
      const box = $(n).parent(), rows = box.children("ul").children("li");
      if (!rows.length) return;
      rows.each((_, item) => {
        const label = $(item).children("div").first().text().replace(/\s+/g," ").trim();
        const clock = $(item).children("b").first().text().replace(/\s+/g," ").trim();
        if (!label || !/^\d{1,2}:\d{2}(?:\s*[-–—]\s*\d{1,2}:\d{2})?$/.test(clock)) return;
        const row = {label,clock,ts:times(clock),evidence:`${clock} ${label}`};
        if (normalize(label) === normalize(mainName)) setRows.push(row);
        else if (/^(pauze|break|intermission)$/.test(normalize(label))) breakRows.push(row);
        else if (!/\b(vip|check in)\b/.test(normalize(label))) extraRows.push(row);
      });
      // These rows are consumed once below; generic readers must not turn
      // the second set into a conflicting main-act assertion.
      box.remove();
    });
  }
  // Effenaar publishes programme time and doors in separate event-bar spans.
  if (officialEffenaar) root.find(".event-bar-item.time").each((_, n) => {
    const start = $(n).find(".time-start-end").first().text().trim();
    const doors = $(n).find(".time-open").first().text().trim();
    consume("START", start, `Programme start: ${start}`);
    consume("DOORS", doors, doors);
    const range = start.match(/^(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})$/);
    if (range) consume("END", range[2], `End: ${range[2]}`);
  });
  root.find(".timeline-item").each((_, n) => consume($(n).find(".title").text().trim(), $(n).find(".time").text(), $(n).text(), true));
  root.find("tr,li,div,[role='row']").each((_, n) => {
    const cells = $(n).children().map((_, c) => $(c).text().trim()).get();
    if (cells.length === 2 && cells.filter(c => times(c).length).length === 1) consume(cells.find(c => !times(c).length), cells.find(c => times(c).length), cells.join(" "));
  });
  // Grid timetables often alternate time/label siblings without row wrappers.
  root.find("div").each((_,n) => {
    const cells = $(n).children("span").map((_,c)=>$(c).text().trim()).get();
    if (cells.length < 4 || cells.length % 2) return;
    for (let i=0;i<cells.length;i+=2) {
      if (/^\d{1,2}:\d{2}$/.test(cells[i])) consume(cells[i+1],cells[i],cells.slice(i,i+2).join(" "));
    }
  });
  const tivoli = kind === "official" &&
    new URL(url).hostname.replace(/^www\./, "") === "tivolivredenburg.nl";
  const noSupport = tivoli && root.find("dt").toArray().some(n =>
    normalize($(n).text()) === "support act" &&
    /^(geen(?: voorprogramma| support(?: act)?)?|no support(?: act)?|none)$/.test(
      normalize($(n).next("dd").text())));
  const unknownSupport = tivoli && root.find("dt").toArray().some(n =>
    /^(support(?: act)?|voorprogramma)$/.test(normalize($(n).text())) &&
    /^(nog niet bekend|tba|unknown|to be announced)$/.test(
      normalize($(n).next("dd").text())));
  // Read support names before assigning programme-start times.
  root.find("dt").each((_, n) => {
    const term = $(n);
    if (!/^(support(?: act)?|voorprogramma)$/.test(normalize(term.text()))) return;
    const dd = tivoli && term.hasClass("description-list__term--group")
      ? term.prev("dd") : term.next("dd");
    if (!dd.length || noSupport) return;
    const links = dd.find("a").map((_, a) => $(a).text().trim()).get();
    const names = links.length ? links : [dd.text().trim()];
    for (const name of names) {
      if (/^[\p{L}\p{N} '&+.-]{2,70}$/u.test(name)
        && !/^(geen(?: voorprogramma| support(?: act)?)?|no support(?: act)?|none|tba|unknown|nog niet bekend)$/i.test(name)
        && !times(name).length && !matchName(name, concert.artist)) {
        supportNames.push(supportName(name));
      }
    }
  });
  root.find("dt").each((_, n) => {
    const term = $(n);
    const reversed = tivoli &&
      term.hasClass("description-list__term--group");
    const dd = reversed ? term.prev("dd") : term.next("dd");
    if (!dd.length) return;
    const label = term.text().trim();
    consume(
      tivoli && noSupport && normalize(label) === "aanvang"
        ? "MAIN ACT" : label,
      dd.text(), `${label} ${dd.text()}`
    );
  });
  // An official page that lists three or more consecutive "19:50 • Name"
  // lines is a running order: every act in it counts, even one discovery
  // never knew (a late addition or replacement), and it is taken as the full
  // bill. Lines are rebuilt from <br> AND block boundaries, so it works
  // whether the venue writes one <p> with <br>s, a <p> per line, or a list.
  if (kind === "official") {
    const ledByTime = /^((?:[01]?\d|2[0-3])[:.][0-5]\d)\s*(?:uur\s*)?[•·|–—:-]\s*([\p{L}\p{N}][\p{L}\p{N} '&+.()\/-]{1,69})$/u;
    const keyword = /^(?:deur(?:en)?(?: open)?|doors?(?: open)?|zaal open|(?:verwacht(?:e)? )?einde?(?:tijd)?|end|expected end|curfew)\b/i;
    const seen = new Set();
    root.find("main,article,section,div,ul,ol,p").each((_, n) => {
      const html = $(n).html();
      if (!html || html.length > 40000) return;
      const text = cheerio.load(html
        .replace(/<br\b[^>]*>/gi, "\n")
        .replace(/<\/(?:p|li|div|h[1-6]|dd|dt|tr|section|article|ul|ol)>/gi, "\n")).text();
      const lines = text.split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
      // Longest run of time-led lines; doors/end lines may sit inside it.
      let run = [], best = [];
      for (const l of lines) {
        if (ledByTime.test(l)) run.push(l);
        else if (!keyword.test(l)) { if (run.length > best.length) best = run; run = []; }
      }
      if (run.length > best.length) best = run;
      if (best.length < 3) return;
      fullTimetable = true;
      for (const l of best) {
        if (seen.has(l)) continue;
        seen.add(l);
        const m = l.match(ledByTime);
        consume(m[2].trim(), m[1], l, true);
      }
    });
  }
  // Explicit labelled fields only. Generic "Start", "Time" and JSON-LD startDate are NOT main-act times.
  root.find("p,li,dt,dd,div,span").each((_, n) => {
    if ($(n).text().replace(/\s+/g," ").trim().length > 300) return;
    const lines = $(n).html()?.replace(/<br\b[^>]*>/gi,"\n"); if (!lines) return;
    for (const line of cheerio.load(lines).text().split(/\n|,\s*(?=(?:doors?|zaal open|voorprogramma|support|hoofdprogramma|main programme)\s*:)/i)) {
      const clean = line.replace(/\bSons of the Town Hall\b/gi,"Sons of Town Hall").replace(/\s+/g," ").trim();
      if (clean.length > 150) continue;
      const m = clean.match(/^(doors?(?: open)?|deur(?:en)?(?: open)?|zaal open|end|einde|eindtijd|expected end|verwacht einde|verwachte eindtijd|start|aanvang|show start|start show|aanvang show|start of event|start programma|programme start|program start|main act|main programme|headliner|hoofdprogramma|support(?: act)?|voorprogramma)\s*[:–•·-]?\s*((?:[01]?\d|2[0-3])[:.][0-5]\d(?:\s*(?:uur|h))?)$/i);
      if (m) consume(m[1],m[2],clean);
      const reversed = clean.match(/^((?:[01]?\d|2[0-3])[:.][0-5]\d)\s*[-–:•·]?\s*(doors?(?: open)?|deur(?:en)?(?: open)?|zaal open|end|einde|eindtijd|expected end|verwacht einde|verwachte eindtijd|start|aanvang|show start|start show|aanvang show|start of event|start programma|programme start|program start|main act|main programme|headliner|hoofdprogramma|support(?: act)?|voorprogramma)$/i);
      if (reversed) consume(reversed[2],reversed[1],clean);
      // Artist-labelled line: name : 21:30, or 21:30 - Hällas. Whole-line match avoids prose dates.
      for (const name of [mainName, ...supportNames]) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
        const pair = clean.match(new RegExp(`^(${escaped})\\s*[:–•·-]?\\s*((?:[01]?\\d|2[0-3])[:.][0-5]\\d(?:\\s*[-–]\\s*(?:[01]?\\d|2[0-3])[:.][0-5]\\d)?)$`,"i")) || clean.match(new RegExp(`^((?:[01]?\\d|2[0-3])[:.][0-5]\\d)\\s*[-–:•·]?\\s*(${escaped})$`,"i"));
        if (pair) consume(name, clean, clean);
      }
    }
  });
  for (const e of matching) {
    if (e.doorTime) {
      const v = String(e.doorTime), wall = wallTime(v,concert);
      const t = wall?.date === concert.date ? wall.time : (/^\d{2}:\d{2}$/.test(v) ? v : null);
      if (t) set("doors","DOORS",t,`doorTime: ${v}`);
    }
    if (e.endDate && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(e.endDate)) {
      const next = new Date(`${concert.date}T12:00Z`); next.setUTCDate(next.getUTCDate()+1);
      const wall = wallTime(e.endDate,concert);
      if (wall && !["00:00","23:59"].includes(wall.time) && [concert.date,next.toISOString().slice(0,10)].includes(wall.date)) {
        // Contradictory metadata cannot override the visible timetable.
        const main = values.get("main");
        if (wall.date === concert.date && main && wall.time <= main.time) continue;
        set("end","END",wall.time,`endDate: ${e.endDate}`);
        if (values.has("end")) values.get("end").dayOffset = wall.date === concert.date ? 0 : 1;
      }
    }
  }
  for (const row of extraRows) {
    consume(row.label,row.clock,row.evidence,true);
    const key = /^(doors?( open)?|zaal open|hall open)$/.test(normalize(row.label))
      ? "doors" : `support:${normalize(row.label)}`;
    const field = values.get(key);
    if (field && row.ts.length === 2) {
      field.endTime=row.ts[1];
      field.endDayOffset=(field.dayOffset || 0)+(row.ts[1]<row.ts[0]?1:0);
    }
  }
  const uniqueSets = [...new Map(setRows.map(row=>[`${row.ts.join("-")}`,row])).values()];
  if (uniqueSets.length === 1 && uniqueSets[0].ts.length === 1) {
    consume(mainName,uniqueSets[0].clock,uniqueSets[0].evidence);
  } else if (uniqueSets.length && uniqueSets.every(row=>row.ts.length === 2)) {
    let offset=0, previous=null;
    const ranges=uniqueSets.map(row=>{
      if(previous && row.ts[0] < previous) offset++;
      const startDay=offset, endDay=startDay+(row.ts[1]<row.ts[0]?1:0);
      previous=row.ts[1];offset=endDay;
      return {...row,dayOffset:startDay,endDayOffset:endDay,
        at:venueInstant(concert.date,row.ts[0],zoneFor(concert),startDay),
        endAt:venueInstant(concert.date,row.ts[1],zoneFor(concert),endDay)};
    });
    // An ordinary evening cannot wrap to tomorrow to conceal overlapping sets.
    const overlap = uniqueSets.some((row,i)=>i && row.ts[0]<uniqueSets[i-1].ts[1]
      && !(uniqueSets[i-1].ts[1]>="18:00" && row.ts[0]<"06:00"));
    if (!overlap && ranges.every((row,i)=>row.at && row.endAt && row.at<row.endAt
      && (!i || ranges[i-1].endAt<=row.at))) {
      const first=ranges[0],last=ranges.at(-1);
      consume(mainName,first.ts[0],ranges.map(row=>row.evidence).join(" / "));
      set("end","END",last.ts[1],last.evidence);
      if(values.has("end"))values.get("end").dayOffset=last.endDayOffset;
      const main=values.get("main");
      if(main) {
        const base={...main};
        const field=row=>({...base,time:row.ts[0],endTime:row.ts[1],dayOffset:row.dayOffset,
          endDayOffset:row.endDayOffset,evidence:row.evidence});
        main.sets=ranges.map(field);
        main.breaks=[...new Map(breakRows.filter(row=>row.ts.length===2).map(row=>[row.clock,row])).values()]
          .flatMap(row=>ranges.slice(0,-1).flatMap((before,i)=>{
            const after=ranges[i+1],start=venueInstant(concert.date,row.ts[0],zoneFor(concert),before.endDayOffset);
            const endDay=before.endDayOffset+(row.ts[1]<row.ts[0]?1:0);
            const end=venueInstant(concert.date,row.ts[1],zoneFor(concert),endDay);
            return start && end && before.endAt<=start && start<end && end<=after.at
              ? [{...field({...row,dayOffset:before.endDayOffset,endDayOffset:endDay}),name:"BREAK"}] : [];
          }));
      }
    }
  }
  // Explicit timetable ranges crossing midnight imply the end is the following day.
  if (values.get("end") && values.get("main") && values.get("end").time < values.get("main").time) values.get("end").dayOffset = 1;
  // Aanvang identifies programme start, not an individual act.
  if (dbstudio && values.has("start")) values.get("start").unassigned = true;
  // An unknown support does not identify when the headliner starts.
  if (unknownSupport && values.has("start")) values.get("start").unassigned = true;
  return { source, noSupport, fullTimetable, mainName, values: Object.fromEntries(values), supportNames: [...new Map(supportNames.flatMap(splitSupportLabel).map(name=>[billingKey(canonicalSupportName(name,concert)),canonicalSupportName(name,concert)])).values()], conflicts: [...conflicts] };
}

export function mergeSchedule(concert, results, now, phase) {
  const old = concert.schedule?.date === concert.date ? concert.schedule : {};
  const byURL = new Map(results.map(r => [r.source.url, r]));
  // Successful sources replace their own old fields, including removed/unconfirmed times.
  // A failed fetch retains its last evidence. A secondary source cannot replace official evidence.
  const fields = [old.doors, old.start, old.main, old.end, ...(old.support || [])].filter(f => f?.time && f.derivedFrom !== "programme-start" && f.sourceUrl && !byURL.has(f.sourceUrl));
  const candidates = fields.filter(f=>!old.support?.includes(f) || splitSupportLabel(f.name).length===1).map(f => ({ key: f === old.doors ? "doors" : f === old.start ? "start" : f === old.main ? "main" : f === old.end ? "end" : `support:${normalize(canonicalSupportName(f.name,concert))}`, f }));
  for (const r of results) for (const [key,f] of Object.entries(r.values)) if (!key.startsWith("support:") || splitSupportLabel(f.name).length===1) candidates.push({key:key.startsWith("support:") ? `support:${normalize(canonicalSupportName(f.name,concert))}` : key,f});
  const selected = new Map(), disputed = new Map();
  for (const {key,f} of candidates) {
    const prior = selected.get(key);
    const rank = x => x.sourceKind === "official" ? 2 : 1;
    if (disputed.get(key) >= rank(f)) continue;
    if (prior && rank(f) === rank(prior) && f.checkedAt === prior.checkedAt && (f.time !== prior.time || f.dayOffset !== prior.dayOffset)) {
      selected.delete(key); disputed.set(key,rank(f)); continue;
    }
    if (!prior || rank(f) > rank(prior) || (rank(f) === rank(prior) && f.checkedAt >= prior.checkedAt)) selected.set(key,f);
  }
  // If an official page was successfully checked but now has no time, do not fall back to weaker old listings.
  if (results.some(r => r.source.kind === "official")) for (const [key,f] of selected) if (f.sourceKind !== "official") selected.delete(key);
  const zone = zoneFor(concert);
  const make = (key, name) => {
    const f = selected.get(key); if (!f || !zone) return { name, time: null };
    const at = venueInstant(concert.date, f.time, zone, f.dayOffset || 0);
    return at ? {...f, name, at} : {name, time:null};
  };
  let names = [...new Map([
    ...(concert.supportingArtists || []),
    ...(old.support || []).map(f=>f.name),
    ...results.flatMap(r=>r.supportNames),
    ...[...selected].filter(([k])=>k.startsWith("support:")).map(([,f])=>f.name)
  ].flatMap(splitSupportLabel).map(name => { const canonical=canonicalSupportName(name,concert); return [normalize(canonical),canonical]; })).values()];
  // A venue's own full running order outranks an older aggregator lineup:
  // acts it doesn't list (cancelled, replaced) are not shown as "TBA".
  const fullTimetable = results.some(r => r.source.kind === "official" && r.fullTimetable);
  if (fullTimetable) names = names.filter(name => selected.get(`support:${normalize(name)}`)?.time);
  const mainNames = [...new Map(results
    .filter(r => r.source.kind === "official" && r.mainName)
    .map(r => [normalize(r.mainName), r.mainName])).values()];
  const mainName = mainNames.length === 1 ? mainNames[0]
    : mainNames.length ? concert.artist : old.main?.name || concert.artist;
  const sources = new Map((old.sources || []).map(s=>[s.url,s]));
  for (const r of results) sources.set(r.source.url,r.source);
  const success = results.length > 0;
  const s = {version:1,date:concert.date,timeZone:zone,doors:make("doors","DOORS"),start:make("start","PROGRAMME START"),support:names.map(name=>make(`support:${normalize(name)}`,name)),main:make("main",mainName),end:make("end","END"),sources:[...sources.values()],lastCheckedAt:success ? now : old.lastCheckedAt || null,lastAttemptAt:now,checks:{...(old.checks || {}),...(success ? {[phase]:now} : {})},lastError:success ? null : "No matching source could be checked"};
  const official = results.filter(r => r.source.kind === "official");
  const absent = official.find(r => r.noSupport === true);
  const contradicts = official.some(r => r.noSupport !== true &&
    Object.keys(r.values).some(k => k.startsWith("support:")));
  if (fullTimetable) s.fullTimetable = true;
  s.noSupport = absent && !contradicts ? {...absent.source} :
    (!official.length && old.noSupport ? old.noSupport : null);
  if (s.noSupport) s.support = [];

  // Assign programme start according to the known lineup.
  const target = s.support.length === 1 ? s.support[0]
    : s.support.length === 0 ? s.main : null;
  const targetKey = target === s.main ? "main"
    : target ? `support:${normalize(canonicalSupportName(target.name,concert))}` : null;
  const conflicted = targetKey && (disputed.has(targetKey)
    || results.some(r => (r.conflicts || []).includes(targetKey)));

  if (s.start?.at && !s.start.unassigned && target && !target.time && !conflicted) {
    Object.assign(target, s.start, {
      name: target.name,
      derivedFrom: "programme-start"
    });
  }
  if (s.start?.time && !target) s.start.unassigned = true;
  // A second official publisher can explicitly identify the previously unnamed start.
  if(s.start?.unassigned && [s.main,...s.support].some(act=>act.time===s.start.time
    && (act.dayOffset || 0)===(s.start.dayOffset || 0)
    && act.derivedFrom!=="programme-start")) delete s.start.unassigned;
  s.refreshRequestedAt = old.refreshRequestedAt || null;
  s.lastOfficialCheckedAt = results.some(r=>r.source.kind === "official") ? now : old.lastOfficialCheckedAt || (old.sources || []).filter(x=>x.kind === "official").map(x=>x.checkedAt).sort().at(-1) || null;
  s.checkStatus = !success ? "failed" : results.some(r=>r.source.kind === "official") ? "official" : "secondary-only";
  // Reject out-of-order schedules rather than guessing which field is wrong.
  const assignedStart=[s.main,...s.support].some(act=>act.time && act.time===s.start?.time
    && (act.dayOffset || 0)===(s.start?.dayOffset || 0));
  const order = [s.doors,...(!s.start.unassigned && !assignedStart ? [s.start] : []),...s.support.sort((a,b)=>String(a.at||"z").localeCompare(String(b.at||"z"))),s.main,s.end].filter(f=>f.at);
  if (order.some((f,i)=>i && f.at < order[i-1].at)) for (const f of order) { f.time=null; delete f.at; }
  return s;
}
