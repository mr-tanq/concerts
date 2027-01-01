// Meetings from a calendar's secret iCal address (Google Calendar: Settings → your
// calendar → "Secret address in iCal format"). No sign-in needed.
import ICAL from 'ical.js';

export const LEAD_MS = 5 * 60_000;   // speak 5 minutes before
export const GRACE_MS = 5 * 60_000;  // still mention it up to 5 minutes after it started (PC was asleep)

/** Occurrences between `from` and `to` (ms): {key, title, location, begin, end, allDay}. Recurring events expanded. */
export function occurrences(icsText, from, to) {
  const comp = new ICAL.Component(ICAL.parse(icsText));
  const vevents = comp.getAllSubcomponents('vevent');
  // Register the calendar's own time zones so local times are right.
  for (const tz of comp.getAllSubcomponents('vtimezone')) {
    try { ICAL.TimezoneService.register(tz); } catch { /* already known */ }
  }
  const exceptions = new Map(); // uid -> Map(recurrence-id ms -> Event)
  const out = [];
  for (const ve of vevents) {
    const ev = new ICAL.Event(ve);
    if (ev.isRecurrenceException()) {
      if (!exceptions.has(ev.uid)) exceptions.set(ev.uid, new Map());
      exceptions.get(ev.uid).set(ev.recurrenceId.toJSDate().getTime(), ev);
    }
  }
  for (const ve of vevents) {
    const ev = new ICAL.Event(ve);
    if (ev.isRecurrenceException()) continue;
    const status = (ve.getFirstPropertyValue('status') || '').toUpperCase();
    if (status === 'CANCELLED') continue;
    const push = (e, start, endT) => {
      const begin = start.toJSDate().getTime();
      const end = endT ? endT.toJSDate().getTime() : begin;
      if (end < from || begin > to) return;
      if ((e.component.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED') return;
      out.push({ key: `${e.uid}@${begin}`, title: e.summary || '(no title)', location: e.location || null, begin, end, allDay: start.isDate });
    };
    if (!ev.isRecurring()) { push(ev, ev.startDate, ev.endDate); continue; }
    const it = ev.iterator();
    let next, guard = 0;
    while ((next = it.next()) && guard++ < 5000) {
      const t = next.toJSDate().getTime();
      if (t > to) break;
      const ex = exceptions.get(ev.uid)?.get(t);
      if (ex) { push(ex, ex.startDate, ex.endDate); continue; }
      const det = ev.getOccurrenceDetails(next);
      push(ev, det.startDate, det.endDate);
    }
  }
  // Moved occurrences whose original time was outside the window.
  for (const m of exceptions.values()) for (const ex of m.values()) {
    const b = ex.startDate.toJSDate().getTime();
    if (b >= from && b <= to && !out.some(o => o.key === `${ex.uid}@${b}`)) {
      out.push({ key: `${ex.uid}@${b}`, title: ex.summary || '(no title)', location: ex.location || null, begin: b, end: ex.endDate?.toJSDate().getTime() ?? b, allDay: ex.startDate.isDate });
    }
  }
  return out.sort((a, b) => a.begin - b.begin);
}

/** Meetings to announce now: start within 5 min (or started < 5 min ago), not all-day, not announced yet. */
export function due(events, now, announced) {
  return events.filter(e => !e.allDay && e.begin - now > -GRACE_MS && e.begin - now <= LEAD_MS && !announced.has(e.key));
}

export function whenText(begin, now, clock) {
  if (begin <= now) {
    const ago = Math.floor((now - begin) / 60_000);
    return ago < 1 ? `Starting now (${clock})` : `Started ${ago} min ago (${clock})`;
  }
  const mins = Math.max(0, Math.ceil((begin - now) / 60_000));
  return mins <= 1 ? `Starting in about a minute (${clock})` : `Starts in ${mins} min, at ${clock}`;
}
