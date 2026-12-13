import { canonicalSupportName, splitSupportLabel, billingKey } from "./artist-lineup.js";
import { attachScheduleRefresh } from "./schedule-refresh.js?v=20261013";

// A venue writing "Support act: Geen" (Dutch for none) means there is no
// support act. Older saved schedules turned that into an act called "Geen"
// holding the programme-start time; read them as the venue meant it: no
// support, and that time belongs to the main act.
export function isNoSupportPlaceholder(name) {
  return /^(geen(?: voorprogramma| support(?: act)?)?|no support(?: act)?|none)$/i.test(String(name || "").trim());
}
export function cleanSchedule(s) {
  if (!Array.isArray(s?.support)) return s;
  const context={artist:s.main?.name};
  // Old multi-act rows are not individual timing evidence. Keep names only;
  // independently published per-act rows retain their own times.
  const byName=new Map();
  let changed=false;
  for(const field of s.support){
    const parts=splitSupportLabel(field?.name);
    if(!parts.length){changed=true;continue;}
    for(const piece of parts){
      const name=canonicalSupportName(piece,context), k=billingKey(name);
      const next=parts.length>1 ? {name,time:null} : {...field,name};
      if(parts.length>1 || name!==field.name)changed=true;
      const prior=byName.get(k);
      if(prior)changed=true;
      if(!prior || (!prior.time && next.time))byName.set(k,next);
      else if(prior.time && next.time && (prior.time!==next.time || (prior.dayOffset||0)!==(next.dayOffset||0)))byName.set(k,{name,time:null});
    }
  }
  if(changed)s={...s,support:[...byName.values()]};
  if (!s.support.some(f => isNoSupportPlaceholder(f?.name))) return s;
  const placeholder = s.support.find(f => isNoSupportPlaceholder(f?.name));
  const support = s.support.filter(f => !isNoSupportPlaceholder(f?.name));
  const main = !support.length && s.main && !s.main.time && placeholder?.time
    ? { ...placeholder, name: s.main.name, derivedFrom: undefined, sets: s.main.sets }
    : s.main;
  return { ...s, support, main, noSupport: support.length ? s.noSupport : true };
}
// Shared venue-local clock. No inferred performance times.
export function localDate(now = Date.now(), zone = "Europe/Amsterdam") {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
  return ["year", "month", "day"].map(k => p.find(x => x.type === k).value).join("-");
}

export function validDate(date) {
  const parsed = Date.parse(`${date}T12:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date || "") && Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === date;
}

export function venueInstant(date, time, zone = "Europe/Amsterdam", dayOffset = 0) {
  if (!validDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time || "") || ![0, 1].includes(dayOffset)) return null;
  const [y, m, d] = date.split("-").map(Number), [h, min] = time.split(":").map(Number);
  const target = Date.UTC(y, m - 1, d + dayOffset, h, min);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const matches = [];
  // Reject ambiguous/nonexistent DST wall times rather than choosing an offset.
  for (let offset = -14; offset <= 14; offset++) {
    const instant = target - offset * 3600000;
    const p = Object.fromEntries(fmt.formatToParts(instant).map(x => [x.type, x.value]));
    if (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) === target) matches.push(instant);
  }
  return matches.length === 1 ? new Date(matches[0]).toISOString() : null;
}

// Recompute all interval boundaries from venue wall time, never cached at values.
function mainSegments(concert) {
  const s=cleanSchedule(concert.schedule),sets=s?.main?.sets;
  if(s?.date!==concert.date || !Array.isArray(sets) || !sets.length || sets.length>24)return [];
  const convert=(field,kind)=>{
    let at,end;
    try {
      at=Date.parse(venueInstant(concert.date,field.time,s.timeZone || "Europe/Amsterdam",field.dayOffset || 0));
      end=Date.parse(venueInstant(concert.date,field.endTime,s.timeZone || "Europe/Amsterdam",field.endDayOffset ?? field.dayOffset ?? 0));
    }catch{return null;}
    return Number.isFinite(at) && Number.isFinite(end) && at<end ? {field,kind,at,end} : null;
  };
  const acts=sets.map(field=>convert(field,"main"));
  if(acts.some((act,i)=>!act || (i && acts[i-1].end>act.at)) || sets[0].time!==s.main.time || (sets[0].dayOffset || 0)!==(s.main.dayOffset || 0))return [];
  const breaks=(Array.isArray(s.main.breaks)?s.main.breaks:[]).slice(0,24)
    .map(field=>convert(field,"break")).filter(Boolean)
    .filter(pause=>acts.slice(0,-1).some((act,i)=>act.end<=pause.at && pause.end<=acts[i+1].at));
  const segments=[...acts,...breaks].sort((a,b)=>a.at-b.at);
  return segments.some((part,i)=>i && segments[i-1].end>part.at)?acts:segments;
}
const waitLabel=(minutes)=>{
  const hours=Math.floor(minutes/60);
  return `${hours ? `${hours}H ` : ""}${String(minutes%60).padStart(hours?2:1,"0")}M`;
};

export function scheduleCountdown(concert, now = Date.now()) {
  const s = cleanSchedule(concert.schedule);
  if (!s || s.date !== concert.date) return "";
  const zone = s.timeZone || "Europe/Amsterdam";
  const startAssigned = [s.main, ...(s.support || [])].some(f =>
    f?.time && f.time === s.start?.time &&
    (f.dayOffset || 0) === (s.start?.dayOffset || 0));
  const fields = [s.doors, ...(startAssigned ? [] : [s.start]), ...(s.support || []), s.main].filter(Boolean);
  const instant = field => {
    // Recompute from wall time; do not trust stale or malformed cached timestamps.
    try { return Date.parse(venueInstant(concert.date, field.time, zone, field.dayOffset || 0)); } catch { return NaN; }
  };
  const end = instant(s.end || {}), main = instant(s.main || {});
  if (Number.isFinite(end) && now >= end) return "SHOW ENDED";
  if (localDate(now, zone) !== concert.date && !(Number.isFinite(end) && now < end && now >= main)) return "";
  const name = (s.main?.name || concert.artist || "MAIN ACT").toUpperCase();
  const segments=mainSegments(concert);
  if(segments.length && now>=segments[0].at) {
    const active=segments.find(part=>part.at<=now && now<part.end);
    if(active?.kind==="main")return `${name} · LIVE NOW`;
    const next=segments.find(part=>part.kind==="main" && part.at>now);
    if(next)return `${active?.kind==="break" ? "BREAK · " : ""}${name} RESUMES IN ${waitLabel(Math.ceil((next.at-now)/60000))}`;
    return `${name} · SETS FINISHED`;
  }
  // Unknown end: a start is known, but we cannot claim it is still live.
  if (Number.isFinite(main) && now >= main) return Number.isFinite(end) ? `${name} · LIVE NOW` : `${name} · START TIME PASSED`;
  const next = fields.map(f => ({ f, at: instant(f) })).filter(x => Number.isFinite(x.at) && x.at > now).sort((a,b) => a.at - b.at)[0];
  if (!next) return "TIMES TBA";
  const minutes = Math.ceil((next.at - now) / 60000), hours = Math.floor(minutes / 60);
  const label = next.f === s.doors ? "DOORS" : next.f === s.start ? (s.support?.length ? "SUPPORT START" : "PROGRAMME START") : next.f === s.main ? name : (next.f.name || "SUPPORT").toUpperCase();
  return `${label} IN ${hours ? `${hours}H ` : ""}${String(minutes % 60).padStart(hours ? 2 : 1, "0")}M`;
}

const escapeHTML = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const safeURL = value => { try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password ? u.href : null; } catch { return null; } };

export function artistLabel(name) {
  const value = String(name || "");
  // Soften venue timetable capitals; preserve short acronyms and mixed-case names.
  if (!/^[\p{L}\s'-]+$/u.test(value) || /\p{Ll}/u.test(value) || !/\p{L}{5}/u.test(value)) return value;
  return value.toLocaleLowerCase().replace(/(^|[\s-])\p{L}/gu, letter => letter.toLocaleUpperCase());
}

// The running order as data: the same rows, times and truth rules that
// scheduleMarkup draws, for other renderings (Ink & Strata's Concert Day).
// A row's `time` is null when no time was announced; nothing is estimated.
export function scheduleRows(concert) {
  const s = cleanSchedule(concert.schedule?.date === concert.date ? concert.schedule : null);
  const zone = s?.timeZone || "Europe/Amsterdam";
  const row = (label, field, role = "", kind = "") => {
    const known = /^([01]\d|2[0-3]):[0-5]\d$/.test(field?.time || "");
    let at = null;
    try { if (known) at = venueInstant(concert.date, field.time, zone, field.dayOffset || 0); } catch {}
    let until=null;
    try { if(known && field.endTime) until=venueInstant(concert.date,field.endTime,zone,field.endDayOffset ?? field.dayOffset ?? (field.endTime<field.time?1:0)); }catch{}
    if(until && (!at || until<=at))until=null;
    return { kind, label, role, time: known ? field.time : null, endTime: until ? field.endTime : null,
      dayOffset: known && field.dayOffset === 1 ? 1 : 0, endDayOffset: until && field.endDayOffset === 1 ? 1 : 0,
      expected: known && field.status === "expected", at, until };
  };
  const supportKey = name => String(name || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const support = s?.noSupport ? [] : [...(s?.support || [])];
  // When the venue published its full running order, the aggregator's
  // lineup must not re-add acts it dropped.
  for (const name of s?.noSupport || s?.fullTimetable ? [] : (concert.supportingArtists || [])) {
    if (name && !isNoSupportPlaceholder(name) && !support.some(field => supportKey(field.name) === supportKey(name))) support.push({ name });
  }
  const segments=mainSegments(concert),setCount=segments.filter(part=>part.kind==="main").length;
  let setIndex=0;
  const mainRows=segments.length ? segments.map(part=>part.kind==="break"
    ? row("BREAK",part.field,"","break")
    : row(s.main.name || concert.artist,part.field,setCount>1?`MAIN ACT · SET ${++setIndex}`:"MAIN ACT","main"))
    : [row(s?.main?.name || concert.artist || "MAIN ACT",s?.main,"MAIN ACT","main")];
  const rows = [row("DOORS", s?.doors, "", "doors"),
    ...support.map(f => row(f.name || "SUPPORT", f, "SUPPORT", "support")),
    ...mainRows,
    row("END", s?.end, "", "end")];
  const sources = [...new Map((s?.sources || []).filter(x => safeURL(x.url)).map(x => [x.url, x])).values()];
  let checked = "Not checked yet";
  if (Number.isFinite(Date.parse(s?.lastCheckedAt))) checked = `Checked ${new Intl.DateTimeFormat("en-GB", { timeZone: zone, day:"2-digit", month:"short", hour:"2-digit", minute:"2-digit" }).format(new Date(s.lastCheckedAt))}`;
  const hasUnknown = [s?.doors,s?.main,s?.end,...support].some(f=>!f?.time);
  const failed = s?.checkStatus === "failed" || (s?.lastAttemptAt && s.lastAttemptAt !== s.lastCheckedAt);
  const partial = s?.checkStatus === "secondary-only";
  const explanation = s?.availability === "unsupported-venue" ? "No confirmed timetable available." : failed ? "Couldn’t refresh. Previously confirmed times are shown." : partial ? "The official timetable could not be verified. Some times may be missing." : s?.availability === "not-published" ? "The venue hasn’t published confirmed times." : !s?.lastCheckedAt ? "Timetable not confirmed yet." : hasUnknown ? "Some times are still unconfirmed." : "Times confirmed.";
  const advertisedStart = s?.start?.unassigned && /^\d{2}:\d{2}$/.test(s.start.time || "") ? s.start.time : null;
  return { rows, sources, checked, explanation, advertisedStart, timeZone: zone };
}

export function scheduleMarkup(concert) {
  const { rows, sources, checked, explanation, advertisedStart, timeZone } = scheduleRows(concert);
  const rowMarkup = r => {
    const clock=r.time ? (r.endTime ? `<span class="schedule-time-range">${escapeHTML(r.time)}–${escapeHTML(r.endTime)}</span>` : escapeHTML(r.time)) + (r.dayOffset===1 || (r.endTime && r.endDayOffset===1) ? ' <small>+1 day</small>' : "") : "TBA";
    return `<div class="schedule-row schedule-row--${r.kind}" data-schedule-kind="${r.kind}"${r.at ? ` data-schedule-at="${escapeHTML(r.at)}"` : ""}${r.until ? ` data-schedule-until="${escapeHTML(r.until)}"` : ""}><dt>${escapeHTML(r.role ? artistLabel(r.label) : r.label)}${r.role ? `<small>${r.role}</small>` : ""}</dt><dd${r.time ? "" : ' class="schedule-tba"'}>${clock}${r.expected ? '<small>expected</small>' : ""}</dd></div>`;
  };
  const advertised = advertisedStart ? `<p class="schedule-check">Published show start: ${escapeHTML(advertisedStart)}. Separate act times have not been confirmed.</p>` : "";
  const footer = `<details class="schedule-sources"><summary><span class="schedule-check">${escapeHTML(checked)}</span><span class="schedule-source-toggle">Details <span aria-hidden="true">⌄</span></span></summary>
    <div class="schedule-source-list"><p class="schedule-check">${escapeHTML(explanation)}</p>
      <p class="schedule-check">All times are local to the venue (${escapeHTML(timeZone)}).</p>
      ${sources.map(x => `<a href="${escapeHTML(safeURL(x.url))}" target="_blank" rel="noopener noreferrer">${escapeHTML(x.label || new URL(x.url).hostname)}${x.kind === "official" ? " · official" : " · secondary"}</a>`).join("")}
    </div></details>`;
  return `<section class="concert-schedule" aria-label="Concert schedule"><p class="whisper">Schedule</p><p class="schedule-live" role="timer" aria-live="off" hidden></p><dl>${rows.map(rowMarkup).join("")}</dl>${advertised}
    <div class="schedule-meta">${footer}<button type="button" class="text-btn" data-refresh-schedule>Refresh</button></div>
    <p class="schedule-check" data-refresh-status role="status" aria-live="polite"></p></section>`;
}

let mounted = null, timer = null, stopRefresh = null;
function tick() {
  if (!mounted?.host.isConnected || document.hidden || !document.getElementById("panel-concerts")?.classList.contains("active")) return;
  const now = Date.now(), p = mounted.host.querySelector(".schedule-live"), text = scheduleCountdown(mounted.concert, now);
  if (p) { p.textContent = text; p.hidden = !text; }
  const rows = [...(mounted.host.querySelectorAll?.(".schedule-row") || [])];
  const main = rows.find(row => row.dataset.scheduleKind === "main");
  const end = rows.find(row => row.dataset.scheduleKind === "end");
  const at = row => Date.parse(row?.dataset.scheduleAt);
  const live = Number.isFinite(at(end)) && now >= at(main) && now < at(end);
  const interval=rows.find(row=>at(row)<=now && now<Date.parse(row.dataset.scheduleUntil));
  const current = text ? (interval || (live && !mounted.concert.schedule?.main?.sets?.length ? main : rows.filter(row => row !== end && at(row) > now).sort((a, b) => at(a) - at(b))[0])) : null;
  for (const row of rows) {
    if (row === current) row.setAttribute("aria-current", "step");
    else row.removeAttribute("aria-current");
  }
}
export function syncScheduleClock() {
  clearInterval(timer); timer = null;
  if (!mounted?.host.isConnected || document.hidden || !document.getElementById("panel-concerts")?.classList.contains("active")) return;
  tick(); timer = setInterval(tick, 15000);
}
export function clearScheduleClock() { clearInterval(timer); timer = null; stopRefresh?.(); stopRefresh = null; mounted = null; }
export function mountSchedule(host, concert) {
  clearScheduleClock(); host.innerHTML = scheduleMarkup(concert); mounted = { host, concert }; syncScheduleClock();
  stopRefresh = attachScheduleRefresh(host,concert,fresh=>{
    Object.assign(concert,fresh);
    mountSchedule(host,concert);
    host.dispatchEvent(new CustomEvent("concert-schedule-updated", {detail:fresh}));
  });
}
