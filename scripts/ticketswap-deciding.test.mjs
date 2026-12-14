// TicketSwap in Deciding (Ink & Strata): a check by hand may be for a
// suggestion, through the same request queue as Going; the scheduled
// refresh stays with Going, and a run still checks at most three concerts.
// Synthetic data only; the refresh script runs as a dry run (no API calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { selectRequestedConcerts } from './lib/ticketswap-requests.mjs';
import { identity } from './lib/ticketswap-matching.mjs';

const SCRIPT = new URL('./refresh-ticketswap.mjs', import.meta.url).pathname;
const concert = (id, artist, date = '2099-05-01') => ({ id, artist, date, venue: 'Paradiso', city: 'Amsterdam', country: 'NL' });
const request = (c, at) => ({ requestId: crypto.randomUUID(), requestedAt: at, identity: identity(c) });

function runDry({ planned, recommendations, requests, requestedMode }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-deciding-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const write = (f, v) => fs.writeFileSync(path.join(dir, 'data', f), JSON.stringify(v));
  write('planned.json', { concerts: planned });
  if (recommendations) write('recommendations.json', { concerts: recommendations });
  write('ticketswap-requests.json', { version: 1, requests });
  write('ticketswap.json', { version: 1, entries: {} });
  try {
    return execFileSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8', env: { ...process.env, TICKETSWAP_REQUESTS: requestedMode ? 'true' : '' } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a requested suggestion is selected like a Going concert, unrequested ones are not', () => {
  const going = concert('planned-a', 'Going Band');
  const asked = concert('rec-b', 'Suggested Band');
  const other = concert('rec-c', 'Other Band');
  const requests = { 'rec-b': request(asked, '2026-12-14T10:00:00Z') };
  const picked = selectRequestedConcerts([going, asked, other], {}, requests, new Date('2026-12-14T12:00:00Z'));
  assert.deepEqual(picked.map(c => c.id), ['rec-b']);
});

test('requested checks stay capped at three a run, oldest request first', () => {
  const list = ['a', 'b', 'c', 'd'].map(x => concert(`rec-${x}`, `Band ${x}`));
  const requests = Object.fromEntries(list.map((c, i) => [c.id, request(c, `2026-12-14T1${i}:00:00Z`)]));
  const picked = selectRequestedConcerts(list, {}, requests, new Date('2026-12-14T20:00:00Z'));
  assert.deepEqual(picked.map(c => c.id), ['rec-a', 'rec-b', 'rec-c']);
});

test('the refresh script reads suggestions only for requested checks', () => {
  const going = concert('planned-a', 'Going Band');
  const asked = concert('rec-b', 'Suggested Band');
  const other = concert('rec-c', 'Other Band');
  const requests = { 'rec-b': request(asked, new Date().toISOString()) };
  const requested = runDry({ planned: [going], recommendations: [asked, other], requests, requestedMode: true });
  assert.match(requested, /Suggested Band/);
  assert.doesNotMatch(requested, /Other Band|Going Band/);
  assert.match(requested, /DRY RUN OK/);

  // The scheduled refresh (no requests mode) never looks at suggestions.
  const scheduled = runDry({ planned: [going], recommendations: [asked, other], requests, requestedMode: false });
  assert.match(scheduled, /Going Band/);
  assert.doesNotMatch(scheduled, /Suggested Band|Other Band/);

  // No suggestions file: requested mode still works for Going.
  const none = runDry({ planned: [going], recommendations: null, requests: { 'planned-a': request(going, new Date().toISOString()) }, requestedMode: true });
  assert.match(none, /Going Band/);
});
