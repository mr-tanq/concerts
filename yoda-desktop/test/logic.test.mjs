import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Perimeter, jumpOffset } from '../src/logic/perimeter.js';
import { styleFromGenres } from '../src/logic/music.js';
import { occurrences, due, whenText } from '../src/logic/calendar.js';
import { challenge, newVerifier } from '../src/logic/pkce.js';

test('perimeter walks all four edges and wraps', () => {
  const p = new Perimeter(1000, 2000, 100, 90, true);
  assert.deepEqual(p.pose(0), { x: 0, y: 1910, rotation: 0, edge: 'bottom' });
  assert.equal(p.pose(900).edge, 'right');
  assert.equal(p.pose(900 + 1900).edge, 'top');
  assert.equal(p.pose(900 + 1900 + 900).edge, 'left');
  assert.equal(p.length, 5600);
  assert.deepEqual(p.pose(10), p.pose(5610));
  assert.equal(p.pose(p.nearest(990, 1000)).edge, 'right');
  assert.equal(p.nearest(500, 1950), 450);
  assert.equal(p.shortest(5500), -100);
  assert.deepEqual(jumpOffset('left', 5), [5, 0]);
  const b = new Perimeter(1000, 2000, 100, 90, false);
  assert.equal(b.pose(3000).x, 900);
  assert.equal(b.pose(3000).edge, 'bottom');
});

test('genre to dance style', () => {
  assert.equal(styleFromGenres(['Metal']), 'headbang');
  assert.equal(styleFromGenres(['Rock', 'Metal']), 'headbang');
  assert.equal(styleFromGenres(['Alternative']), 'guitar');
  assert.equal(styleFromGenres(['Rap/Hip Hop']), 'dance');
  assert.equal(styleFromGenres(['Reggaeton']), 'tango');
  assert.equal(styleFromGenres(['Reggae']), 'chill');
  assert.equal(styleFromGenres(['Kids']), null);
  assert.equal(styleFromGenres([]), null);
});

const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:test
BEGIN:VEVENT
UID:one
DTSTART:20270105T100000Z
DTEND:20270105T103000Z
SUMMARY:Standup
LOCATION:Room 4
END:VEVENT
BEGIN:VEVENT
UID:weekly
DTSTART:20270101T090000Z
DTEND:20270101T093000Z
RRULE:FREQ=DAILY;COUNT=10
SUMMARY:Daily sync
END:VEVENT
BEGIN:VEVENT
UID:weekly
RECURRENCE-ID:20270105T090000Z
DTSTART:20270105T091500Z
DTEND:20270105T094500Z
SUMMARY:Daily sync (moved)
END:VEVENT
BEGIN:VEVENT
UID:allday
DTSTART;VALUE=DATE:20270105
DTEND;VALUE=DATE:20270106
SUMMARY:Holiday
END:VEVENT
BEGIN:VEVENT
UID:gone
DTSTART:20270105T110000Z
DTEND:20270105T113000Z
STATUS:CANCELLED
SUMMARY:Cancelled
END:VEVENT
END:VCALENDAR`;

test('calendar: recurring, moved, all-day and cancelled events', () => {
  const day = Date.UTC(2027, 0, 5);
  const ev = occurrences(ics, day, day + 24 * 3600e3);
  const titles = ev.map(e => e.title);
  assert.ok(titles.includes('Standup'));
  assert.ok(titles.includes('Daily sync (moved)'));
  assert.ok(!titles.includes('Daily sync'), 'the moved occurrence replaces the original');
  assert.ok(!titles.includes('Cancelled'));
  const moved = ev.find(e => e.title === 'Daily sync (moved)');
  assert.equal(moved.begin, Date.UTC(2027, 0, 5, 9, 15));
  const now = Date.UTC(2027, 0, 5, 9, 56);
  const d = due(ev, now, new Set());
  assert.deepEqual(d.map(e => e.title), ['Standup']);      // 4 min away
  assert.deepEqual(due(ev, now, new Set([d[0].key])), []);
  assert.ok(!due(ev, Date.UTC(2027, 0, 5, 0, 0), new Set()).some(e => e.allDay));
  assert.equal(whenText(now + 4 * 60e3, now, '10:00'), 'Starts in 4 min, at 10:00');
  assert.equal(whenText(now - 90e3, now, '09:54'), 'Started 1 min ago (09:54)');
});

test('PKCE matches RFC 7636', () => {
  assert.equal(challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.equal(newVerifier().length, 64);
});
