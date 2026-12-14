import { selectRequestedConcerts } from './lib/ticketswap-requests.mjs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createWorkerRequest } from './lib/ticketswap-worker.mjs';
import { selectConcerts, checkConcert } from './lib/ticketswap-going.mjs';

const live = process.argv.includes('--live');
const limit = Number(process.env.TICKETSWAP_LIMIT || 3);

if (!Number.isInteger(limit) || limit < 1 || limit > 3) {
  throw new Error('Limit must be 1–3');
}

const planned = JSON.parse(await readFile('data/planned.json', 'utf8'));
if (!Array.isArray(planned.concerts)) throw new Error('Invalid Going data');

// Deciding's public suggestions (data/recommendations.json), minus any
// already in Going. A missing or invalid file only means none.
async function readSuggestions(going) {
  try {
    const recs = JSON.parse(await readFile('data/recommendations.json', 'utf8'));
    const ids = new Set(going.map(c => c.id));
    return Array.isArray(recs.concerts) ? recs.concerts.filter(c => c && !ids.has(c.id)) : [];
  } catch {
    return [];
  }
}

let snapshot;
try {
  snapshot = JSON.parse(await readFile('data/ticketswap.json', 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
  snapshot = { version: 1, entries: {} };
}

if (snapshot.version !== 1 || !snapshot.entries
  || typeof snapshot.entries !== 'object'
  || Array.isArray(snapshot.entries)) {
  throw new Error('Invalid TicketSwap data');
}

const now = new Date();
const requestedMode = process.env.TICKETSWAP_REQUESTS === 'true';
let requests = {};
if (requestedMode) {
  const queue = JSON.parse(
    await readFile('data/ticketswap-requests.json', 'utf8')
  );
  if (queue.version !== 1 || !queue.requests
    || typeof queue.requests !== 'object'
    || Array.isArray(queue.requests)) {
    throw new Error('Invalid request queue');
  }
  requests = queue.requests;
}
// A check by hand may also be for a suggestion in Deciding (Ink & Strata):
// only the requested ones, still at most three a run. The scheduled refresh
// stays with Going.
const candidates = requestedMode
  ? [...planned.concerts, ...await readSuggestions(planned.concerts)]
  : planned.concerts;
const selected = requestedMode
  ? selectRequestedConcerts(candidates, snapshot.entries, requests, now)
  : selectConcerts(planned.concerts, snapshot.entries, now, limit);

console.table(selected.map(c => ({
  artist: c.artist,
  date: c.date,
  venue: c.venue
})));

if (!live) {
  console.log('DRY RUN OK — no API calls, no credits used, no data written.');
} else if (selected.length) {
  const request = await createWorkerRequest();

  for (const c of selected) {
    snapshot.entries[c.id] = await checkConcert(
      c, snapshot.entries[c.id], request, new Date(),
      requestedMode ? requests[c.id].selectedEventId : null
    );
    if (requestedMode) {
      snapshot.entries[c.id].requestId = requests[c.id].requestId;
    }
    console.log(c.artist, snapshot.entries[c.id].status,
      snapshot.entries[c.id].lastError || '');
  }

  snapshot.updatedAt = new Date().toISOString();
  await writeFile('data/ticketswap.json.tmp', JSON.stringify(snapshot, null, 2) + '\n');
  await rename('data/ticketswap.json.tmp', 'data/ticketswap.json');
}
