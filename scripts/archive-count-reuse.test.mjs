import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildArchiveView, getOverview, getSignature, getMilestones, getPeakYear,
  getPatterns, getTimeline, getOnThisDay, getExploreOptions
} from '../js/archive-stats.js';

const today = new Date(2026, 11, 19);
function independentView(concerts) {
  return {
    overview: getOverview(concerts),
    signature: getSignature(concerts),
    milestones: getMilestones(concerts),
    peakYear: getPeakYear(concerts),
    patterns: getPatterns(concerts),
    timeline: getTimeline(concerts),
    onThisDay: getOnThisDay(concerts, today),
    explore: getExploreOptions(concerts)
  };
}

test('archive view reads each uncurated fallback lineup only once', () => {
  let reads = 0;
  const concerts = Array.from({ length: 350 }, (_, i) => ({
    date: `${2010 + i % 16}-06-01`, artist: `Headliner ${i % 80}`,
    get supportingArtists() {
      reads++;
      return [`Support ${i % 23}`, 'Recurring artist'];
    }
  }));
  const view = buildArchiveView(concerts, today);
  assert.equal(view.signature.topArtist.count, 350);
  assert.equal(reads, concerts.length);
});

test('shared counts preserve all independent archive views, including curated and empty lineups', () => {
  const concerts = [
    { date: '2021-12-19', lineup: ['Móno', 'MONO', 'Other'], venue: "dB's", city: 'Utrecht' },
    { date: '2022-01-03', artist: 'Ignored', seenArtists: ['mono', 'Guest'], venue: 'dB’s', city: 'Utrecht' },
    { date: '2023-02-04', artist: 'Ignored', seenArtists: [], venue: '013', city: 'Tilburg' },
    { date: '2024-12-19', artist: 'Solo', supportingArtists: ['Guest'], venue: 'Poppodium 013', city: 'Tilburg' }
  ];
  for (const input of [[], concerts, concerts.slice(1)]) {
    assert.deepEqual(buildArchiveView(input, today), independentView(input));
  }
  assert.equal(buildArchiveView(concerts, today).overview.uniqueArtists, 4);
});

test('artist rows remain independent across sections and rebuilds reflect edits', () => {
  const concerts = [{ date: '2020-12-19', lineup: ['Band', 'Guest'] }];
  const first = buildArchiveView(concerts, today);
  first.signature.topArtist.count = 999;
  assert.equal(first.patterns.mostSeenArtists[0].count, 1);
  first.patterns.mostSeenArtists[0].name = 'changed';
  assert.equal(first.explore.artist[0].name, 'Band');
  concerts[0].seenArtists = ['Guest'];
  const updated = buildArchiveView(concerts, today);
  assert.deepEqual(updated, independentView(concerts));
  assert.deepEqual(updated.explore.artist, [{ name: 'Guest', count: 1 }]);
});
