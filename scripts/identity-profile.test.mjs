import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp, mkdir, copyFile, writeFile, readFile, rm
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readIdentityProfile } from './lib/identity-profile.mjs';
import { initIdentity, renderHero } from '../js/identity.js';

const previous = {
  meta: { lastfmUser: 'errz', lastUpdated: 'old' },
  profile: { totalScrobbles: 1234 },
  topArtistsOverall: [{ name: 'Previous', playcount: 10, url: null }],
  topArtistsMonth: [{ name: 'Previous', playcount: 4, url: null }],
  artistCounts: { overall: { previous: 10 }, month: { previous: 4 } },
  marker: 'keep this snapshot'
};
const info = value => ({
  user: {
    name: 'errz', playcount: value,
    registered: { unixtime: '1227900308' }
  }
});

test('valid totals, including corrections, are accepted', () => {
  for (const value of ['1235', 1235, 1200]) {
    assert.equal(
      readIdentityProfile(info(value), 'errz', previous).totalScrobbles,
      Number(value)
    );
  }
});

test('missing and invalid counts never become zero', () => {
  for (const value of [
    undefined, null, '', ' ', 'invalid', -1, 1.5,
    true, [], {}, Infinity, '1e3'
  ]) {
    assert.throws(() => readIdentityProfile(info(value), 'errz', previous));
  }
});

test('zero cannot replace a previous positive total', () => {
  assert.throws(() => readIdentityProfile(info('0'), 'errz', previous));
  assert.equal(readIdentityProfile(info('0'), 'errz').totalScrobbles, 0);
});

test('wrong accounts and missing profiles are rejected', () => {
  assert.throws(() => readIdentityProfile({}, 'errz', previous));
  assert.throws(() => readIdentityProfile(info('1235'), 'another-user', previous));
  assert.equal(
    readIdentityProfile(info('1235'), 'ERRZ', previous).totalScrobbles,
    1235
  );
});

test('invalid registration dates are rejected', () => {
  const data = info('1235');
  data.user.registered = {};
  assert.throws(() => readIdentityProfile(data, 'errz', previous));
});

for (const [code, message, reason] of [
  [10, 'Invalid API key: secret + &; another-private-value', /Last\.fm error 10: Invalid API key/],
  [33, 'Invalid User-Agent: secret + &; another-private-value', /Last\.fm error 33: Last\.fm rejected the User-Agent/]
]) test(`user.getinfo reports a safe 403 reason for error ${code}`, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'identity-request-'));
  try {
    await mkdir(path.join(dir, 'scripts/lib'), { recursive: true });
    await mkdir(path.join(dir, 'data'));
    for (const file of ['fetch-identity.mjs', 'lib/identity-profile.mjs']) {
      await copyFile(new URL(file, import.meta.url), path.join(dir, 'scripts', file));
    }
    const target = path.join(dir, 'data/identity.json');
    const before = JSON.stringify(previous);
    await writeFile(target, before);
    const mock = `
      globalThis.fetch = async (url, options) => {
        const request = new URL(url);
        if (request.searchParams.get('method') !== 'user.getinfo'
          || request.searchParams.get('user') !== 'name + &'
          || request.searchParams.get('api_key') !== 'secret + &'
          || request.searchParams.get('format') !== 'json'
          || !options.headers['User-Agent']?.includes('concerts-identity'))
          throw new Error('Bad request');
        return { ok: false, status: 403, json: async () => ({
          error: ${code}, message: ${JSON.stringify(message)}
        }) };
      };`;
    const proc = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(mock),
      path.join(dir, 'scripts/fetch-identity.mjs')
    ], {
      encoding: 'utf8', timeout: 15000,
      env: { LASTFM_USER: 'name + &', LASTFM_API_KEY: 'secret + &' }
    });
    assert.ifError(proc.error);
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, /user\.getinfo: HTTP 403/);
    assert.match(proc.stderr, reason);
    assert.match(proc.stderr, /::error title=Identity fetch::Identity fetch:/);
    assert.doesNotMatch(proc.stderr + proc.stdout, /secret \+ &|another-private-value|retrying/);
    assert.equal(await readFile(target, 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [title, playcount, succeeds, duplicateArtists, tracks = [], albums = [], recent = [], failRecent = false] of [
  ['invalid refresh preserves the entire file', '0', false, false],
  ['valid refresh publishes complete JSON', '1235', true, false],
  ['duplicate artists across pages are deduplicated', '1235', true, true],
  ['incomplete artist totals are published as lower bounds', '1235', true, 'incomplete'],
  ['invalid artist counts preserve the snapshot', '1235', false, 'invalid'],
  ['repeated artist pages are published as lower bounds', '1235', true, 'repeated'],
  ['empty incomplete pages retain previous artist data', '1235', true, 'empty'],
  ['recent fetch failure preserves the snapshot', '1235', false, false, [], [], [], true],
  ['403 preserves the snapshot and is not retried', '1235', false, false, [], [], [], 403],
  ['408 preserves the snapshot and is retried', '1235', false, false, [], [], [], 408],
  ['stalled 403 body times out and preserves the snapshot', '1235', false, false, [], [], [], 'stalled'],
  ['invalid top-track count preserves the snapshot', '1235', false, false, [{ name: 'Bad', playcount: 'bad' }]],
  ['negative album count preserves the snapshot', '1235', false, false, [], [{ name: 'Bad', playcount: -1 }]],
  ['missing album count preserves the snapshot', '1235', false, false, [], [{ name: 'Bad' }]],
  ['fractional top-track count preserves the snapshot', '1235', false, false, [{ name: 'Bad', playcount: 1.5 }]],
  ['valid counts and recent dates are retained', '1235', true, false,
    [{ name: 'Track', playcount: '0' }], [{ name: 'Album', playcount: '12' }],
    [
      { name: 'Valid', artist: { '#text': 'Artist' }, date: { uts: '1700000000' } },
      { name: 'Invalid', artist: { '#text': 'Artist' }, date: { uts: 'bad' } },
      { name: 'Out of range', artist: { '#text': 'Artist' }, date: { uts: '999999999999999' } },
      { name: 'Now playing', artist: { '#text': 'Artist' } }
    ]]
]) test(title, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'identity-guard-'));
  try {
    await mkdir(path.join(dir, 'scripts/lib'), { recursive: true });
    await mkdir(path.join(dir, 'data'));

    for (const file of ['fetch-identity.mjs', 'lib/identity-profile.mjs']) {
      await copyFile(
        new URL(file, import.meta.url),
        path.join(dir, 'scripts', file)
      );
    }

    const target = path.join(dir, 'data/identity.json');
    const before = JSON.stringify(previous);
    await writeFile(target, before);

    const mock = `
      const nativeTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) =>
        nativeTimeout(fn, ms >= 10000 ? ${failRecent === 'stalled' ? 5 : 'ms'} : 0, ...args);
      globalThis.fetch = async (url, options) => {
        const request = new URL(url);
        const method = request.searchParams.get('method');
        if (${Boolean(failRecent)} && method === 'user.getrecenttracks')
          return { ok: false, status: ${failRecent === 403 || failRecent === 'stalled' ? 403 : failRecent === 408 ? 408 : 500},
            json: ${failRecent === 'stalled'
    ? `() => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))))`
    : `async () => ({ error: ${failRecent === 408 ? 16 : 10}, message: 'do not log this' })`} };
        const json = method === 'user.getinfo'
          ? ${JSON.stringify(info(playcount))}
          : method === 'user.gettopartists'
          ? ${duplicateArtists === true ? `{
              topartists: {
                artist: request.searchParams.get('page') === '1'
                  ? [{ name: 'Air Liquide', playcount: '5' }]
                  : [
                      { name: 'Air Liquide', playcount: '1' },
                      { name: 'Artist B', playcount: '2' }
                    ],
                '@attr': { total: '3', totalPages: '2' }
              }
            }` : duplicateArtists ? `{
              topartists: {
                artist: ${duplicateArtists === 'empty' ? '[]' : `[{ name: 'Artist', playcount: ${duplicateArtists === 'invalid' ? 'true' : "'5'"} }]`},
                '@attr': { total: '${duplicateArtists === 'repeated' ? 2 : 3}', totalPages: '${duplicateArtists === 'repeated' ? 2 : 1}' }
              }
            }` : `{ topartists: { artist: [],
              '@attr': { total: '0', totalPages: '0' } } }`}
          : method === 'user.gettoptracks'
          ? { toptracks: { track: ${JSON.stringify(tracks)} } }
          : method === 'user.gettopalbums'
          ? { topalbums: { album: ${JSON.stringify(albums)} } }
          : { recenttracks: { track: ${JSON.stringify(recent)},
              '@attr': { totalPages: '1' } } };
        return { ok: true, json: async () => json };
      };`;

    const proc = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(mock),
      path.join(dir, 'scripts/fetch-identity.mjs')
    ], {
      encoding: 'utf8', timeout: 15000,
      env: { LASTFM_USER: 'errz', LASTFM_API_KEY: 'test-key' }
    });

    assert.ifError(proc.error);
    const after = await readFile(target, 'utf8');

    if (succeeds) {
      assert.equal(proc.status, 0, proc.stderr);
      const snapshot = JSON.parse(after);
      assert.equal(snapshot.profile.totalScrobbles, 1235);
      assert.ok(Number.isFinite(Date.parse(snapshot.meta.lastFetchedAt)));
      assert.notEqual(snapshot.meta.lastUpdated, previous.meta.lastUpdated);
      if (recent.length) {
        assert.equal(snapshot.topTracks[0].playcount, 0);
        assert.equal(snapshot.topAlbums[0].playcount, 12);
        assert.deepEqual(snapshot.recentTracks.map(track => track.name), ['Valid']);
        assert.deepEqual(snapshot.topTracksByArtist.artist, [{ name: 'Valid', playcount: 1 }]);
      }
      if (duplicateArtists === true) {
        assert.equal(snapshot.meta.artistCountsComplete, false);
        assert.deepEqual(snapshot.topArtistsOverall, [
          { name: 'Air Liquide', playcount: 5, url: null },
          { name: 'Artist B', playcount: 2, url: null }
        ]);
        assert.equal(snapshot.artistCounts.overall['air liquide'], 5);
      }
      if (duplicateArtists === 'incomplete' || duplicateArtists === 'repeated') {
        assert.equal(snapshot.meta.artistCountsComplete, false);
        assert.equal(snapshot.artistCounts.overall.artist, 5);
      }
      if (duplicateArtists === 'empty') {
        assert.equal(snapshot.meta.artistCountsComplete, false);
        assert.deepEqual(snapshot.meta.artistCountsStale, ['overall', 'month']);
        assert.deepEqual(snapshot.topArtistsOverall, previous.topArtistsOverall);
        assert.deepEqual(snapshot.artistCounts, previous.artistCounts);
      }

      snapshot.meta.lastUpdated = '2020-01-01T00:00:00.000Z';
      snapshot.meta.lastFetchedAt = '2020-01-02T00:00:00.000Z';
      await writeFile(target, JSON.stringify(snapshot));
      const again = spawnSync(process.execPath, [
        '--import', 'data:text/javascript,' + encodeURIComponent(mock),
        path.join(dir, 'scripts/fetch-identity.mjs')
      ], {
        encoding: 'utf8', timeout: 15000,
        env: { LASTFM_USER: 'errz', LASTFM_API_KEY: 'test-key' }
      });
      assert.equal(again.status, 0, again.stderr);
      const refreshed = JSON.parse(await readFile(target, 'utf8'));
      assert.equal(refreshed.meta.lastUpdated, '2020-01-01T00:00:00.000Z');
      assert.ok(Date.parse(refreshed.meta.lastFetchedAt) > Date.parse('2020-01-02T00:00:00.000Z'));
    } else {
      assert.notEqual(proc.status, 0);
      assert.equal(after, before);
      if (failRecent === 403) {
        assert.match(proc.stderr, /HTTP 403, Last.fm error 10/);
        assert.doesNotMatch(proc.stderr, /retrying|do not log this/);
      }
      if (failRecent === 408) {
        assert.match(proc.stderr, /HTTP 408, Last.fm error 16/);
        assert.equal((proc.stderr.match(/retrying/g) || []).length, 2);
      }
      if (failRecent === 'stalled') assert.match(proc.stderr, /HTTP 403/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Self hides routine fetch diagnostics while preserving freshness warnings', () => {
  initIdentity({ el: html => html, esc: String });
  const root = { innerHTML: '', appendChild(html) { this.html = html; } };
  const data = {
    meta: { lastUpdated: '2020-01-01T00:00:00.000Z', lastFetchedAt: new Date().toISOString() },
    profile: { totalScrobbles: 1 }
  };
  assert.equal(renderHero(root, data), true);
  assert.doesNotMatch(root.html, /last successful fetch|data updated|out of date/);
  data.meta.artistCountsStale = ['month'];
  renderHero(root, data);
  assert.match(root.html, /Some listening stats may be out of date/);
  delete data.meta.lastFetchedAt;
  renderHero(root, data);
  assert.doesNotMatch(root.html, /last successful fetch|data updated/);
});

test('Self labels the frozen snapshot and ignores retired workflow failures', () => {
  initIdentity({ el: html => html, esc: String });
  const root = { innerHTML: '', appendChild(html) { this.html = html; } };
  const data = {
    meta: { lastUpdated: '2020-01-01T00:00:00.000Z' },
    profile: { totalScrobbles: 1 },
    fetchStatus: { state: 'failed', reason: 'HTTP 403' }
  };
  assert.equal(renderHero(root, data), true);
  assert.match(root.html, /snapshot 2020-01-01/);
  assert.doesNotMatch(root.html, /HTTP 403|fetch failed|out of date/);
});
