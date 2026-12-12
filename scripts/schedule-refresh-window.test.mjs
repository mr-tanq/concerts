import test from 'node:test';
import assert from 'node:assert/strict';
import { schedulePhase, periodicRun } from './enrich-concert-schedules.mjs';

const now = Date.parse('2026-10-16T08:00:00Z');
const concert = {
  id: 'later', artist: 'Example Band', date: '2027-02-18',
  venue: 'Example Venue', city: 'Utrecht', country: 'NL'
};

const requested = (minutes = 1) => ({
  ...concert,
  schedule: {
    date: concert.date,
    refreshRequestedAt: new Date(now - minutes * 60000).toISOString()
  }
});

test('manual refresh works at any future distance', () => {
  for (const days of [8, 32, 125, 365]) {
    const date = new Date(now + days * 86400000).toISOString().slice(0, 10);
    const c = requested();
    c.date = date;
    c.schedule.date = date;
    assert.equal(schedulePhase(c, 'next', now), 'manual');
  }
});

test('automatic checks reach every night: within a week as before, slowly beyond', () => {
  // Never checked and more than a week away: one initial check.
  assert.equal(schedulePhase(concert, 'next', now), 'initial');
  assert.equal(schedulePhase(concert, concert.id, now), 'initial');
  assert.equal(schedulePhase({
    ...concert, date: '2026-10-20'
  }, 'next', now), 'initial');
});

test('completed requests and cooldown remain respected', () => {
  const completed = requested();
  completed.schedule.lastAttemptAt = new Date(now - 30000).toISOString();
  assert.equal(schedulePhase(completed, 'next', now), null);

  const cooldown = requested();
  cooldown.schedule.lastAttemptAt =
    new Date(now - 2 * 60000).toISOString();

  assert.equal(schedulePhase(cooldown, 'next', now), null);
  assert.equal(
    schedulePhase(cooldown, 'next', now + 5 * 60000),
    'manual'
  );
});

test('past concerts, invalid dates and expired requests are skipped', () => {
  assert.equal(schedulePhase({
    ...requested(), date: '2026-10-15'
  }, 'next', now), null);

  assert.equal(schedulePhase({
    ...requested(), date: 'invalid'
  }, 'next', now), null);

  // An expired request is no longer manual; the night falls back to the slow schedule.
  assert.notEqual(schedulePhase(requested(25 * 60), 'next', now), 'manual');
});

const checked = (date, hoursAgo) => ({ ...concert, date,
  schedule: { date, lastCheckedAt: new Date(now - hoursAgo * 3600000).toISOString(), lastAttemptAt: new Date(now - hoursAgo * 3600000).toISOString() } });
const inDays = (d) => new Date(now + d * 86400000).toISOString().slice(0, 10);

test('far nights: weekly beyond 30 days, daily within 30 days', () => {
  assert.equal(schedulePhase(checked(inDays(90), 6 * 24), 'next', now), null);
  assert.equal(schedulePhase(checked(inDays(90), 7 * 24), 'next', now), 'periodic');
  assert.equal(schedulePhase(checked(inDays(20), 20), 'next', now), null);
  assert.equal(schedulePhase(checked(inDays(20), 24), 'next', now), 'periodic');
  // Never twice within 50 minutes, whatever the distance.
  assert.equal(schedulePhase(checked(inDays(20), 0.5), 'next', now), null);
  // Within a week the timed phases are unchanged: checked yesterday, 4 days out → wait.
  assert.equal(schedulePhase(checked(inDays(4), 20), 'next', now), null);
});

test('far-ahead checks run in batches every two hours', () => {
  assert.equal(periodicRun(Date.parse('2026-12-13T10:17:00Z')), true);
  assert.equal(periodicRun(Date.parse('2026-12-13T10:38:00Z')), true);
  assert.equal(periodicRun(Date.parse('2026-12-13T10:47:00Z')), false);
  assert.equal(periodicRun(Date.parse('2026-12-13T11:17:00Z')), false);
});
