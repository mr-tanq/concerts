import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  commitJSONFiles, createTransactionCache, gitBlobSha,
  mutateJSONFiles, clearTransactionCache
} from '../js/github-transaction.js';

const R = 'data/recommendations.json';
const P = 'data/planned.json';
const H = 'data/recommendation-history.json';

const blobSha = text => createHash('sha1')
  .update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const fail = status => Object.assign(new Error('GitHub ' + status), { status });

// A small GitHub: commits hold file text, contents answer with the git blob
// sha and honour If-None-Match exactly like api.github.com (304 when the file
// at that ref has that blob sha), and every call and byte is counted.
function github(start) {
  const commits = new Map([['c0', { files: { ...start }, tree: 't0' }]]);
  const trees = new Map([['t0', { ...start }]]);
  let head = 'c0', n = 0;
  const log = [];
  const stats = { down: 0, up: 0, notModified: 0, publications: 0 };
  let beforePatch = null, branch = 'main';

  const request = async (endpoint, options = {}) => {
    const method = options.method || 'GET';
    log.push({ endpoint, method, ifNoneMatch: options.ifNoneMatch || null });
    if (options.body) stats.up += options.body.length;
    if (!endpoint) return { default_branch: branch };
    if (endpoint === 'git/ref/heads/' + branch) return { object: { sha: head } };
    if (endpoint.startsWith('git/ref/heads/')) throw fail(404);
    if (method === 'GET' && endpoint.startsWith('git/commits/')) {
      return { tree: { sha: commits.get(endpoint.slice(12)).tree } };
    }
    if (endpoint.startsWith('contents/')) {
      const u = new URL('https://x.test/' + endpoint);
      const commit = commits.get(u.searchParams.get('ref'));
      assert.ok(commit, 'reads must name a fixed commit');
      const text = commit.files[u.pathname.slice(10)];
      const sha = blobSha(text);
      if (options.ifNoneMatch && options.ifNoneMatch === sha) {
        stats.notModified++;
        return { notModified: true };
      }
      const content = Buffer.from(text).toString('base64');
      stats.down += content.length;
      return { encoding: 'base64', content, sha };
    }
    const body = JSON.parse(options.body);
    if (endpoint === 'git/trees') {
      const files = { ...trees.get(body.base_tree) };
      for (const e of body.tree) files[e.path] = e.content;
      const sha = 't' + ++n;
      trees.set(sha, files);
      return { sha };
    }
    if (endpoint === 'git/commits') {
      const sha = 'c' + ++n;
      commits.set(sha, {
        files: trees.get(body.tree), tree: body.tree, parent: body.parents[0]
      });
      return { sha };
    }
    if (endpoint === 'git/refs/heads/' + branch) {
      if (beforePatch) { const f = beforePatch; beforePatch = null; f(); }
      if (commits.get(body.sha).parent !== head) throw fail(422);
      head = body.sha;
      stats.publications++;
      return { object: { sha: head } };
    }
    throw new Error('unexpected ' + endpoint);
  };

  return {
    request, log, stats,
    file: p => JSON.parse(commits.get(head).files[p]),
    text: p => commits.get(head).files[p],
    // Another writer lands on main just before our ref update.
    concurrent(change) {
      beforePatch = () => {
        const files = { ...commits.get(head).files };
        change(files);
        trees.set('tx', files);
        commits.set('cx', { files, tree: 'tx', parent: head });
        head = 'cx';
      };
    },
    rename(next) { branch = next; },
    reset() { log.length = 0; Object.assign(stats, { down: 0, up: 0, notModified: 0 }); }
  };
}

const start = () => ({
  [R]: pretty({ meta: {}, concerts: [{ id: 'rec-1' }, { id: 'rec-2' }, { id: 'rec-3' }] }),
  [P]: pretty({ meta: {}, concerts: [], filler: 'x'.repeat(20000) }),
  [H]: pretty({ plannedIds: [], dismissed: [], filler: 'y'.repeat(30000) }),
  'data/artist-images.json': pretty({ images: {} })
});

const plan = id => files => {
  files[R].concerts = files[R].concerts.filter(c => c.id !== id);
  if (!files[P].concerts.some(c => c.id === id)) files[P].concerts.push({ id });
  if (!files[H].plannedIds.includes(id)) files[H].plannedIds.push(id);
};

test('git blob sha matches git for ASCII and Greek text', async () => {
  for (const text of ['', '{"a":1}\n', pretty({ artist: 'Μπάντα — Θεσσαλονίκη' })]) {
    assert.equal(await gitBlobSha(text), blobSha(text));
  }
});

test('first save: 5 sequential steps, no repository read afterwards', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  await commitJSONFiles(g.request, [R, P, H], plan('rec-1'), 'Plan', 4, cache);
  const calls = g.log.map(c => c.method + ' ' + c.endpoint.split('?')[0]);
  assert.deepEqual(calls.slice(0, 2), ['GET ', 'GET git/ref/heads/main']);
  assert.equal(calls.length, 9);
  assert.equal(g.stats.publications, 1);

  g.reset();
  await commitJSONFiles(g.request, [R, P, H], plan('rec-2'), 'Plan', 4, cache);
  assert.equal(g.log.length, 8, 'no repository read: branch remembered');
  assert.equal(g.log[0].endpoint, 'git/ref/heads/main');
  assert.equal(g.stats.notModified, 3, 'all three files confirmed by 304');
  assert.equal(g.stats.down, 0, 'nothing downloaded');
  assert.deepEqual(g.file(P).concerts.map(c => c.id), ['rec-1', 'rec-2']);
});

test('base commit and files are requested together after the head', async () => {
  const g = github(start());
  let inFlight = 0, peak = 0;
  const request = async (endpoint, options) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    try { return await g.request(endpoint, options); } finally { inFlight--; }
  };
  await commitJSONFiles(request, [R, P, H], plan('rec-1'), 'Plan', 4, createTransactionCache());
  assert.equal(peak, 4, 'git/commits + 3 contents in parallel');
});

test('conflict retry reads the new head: changed file fresh, others by 304', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  await commitJSONFiles(g.request, [R, P, H], plan('rec-1'), 'Plan', 4, cache);
  g.reset();
  g.concurrent(files => {
    const p = JSON.parse(files[P]);
    p.concerts.push({ id: 'from-elsewhere' });
    files[P] = pretty(p);
    files['data/artist-images.json'] = pretty({ images: { a: 1 } });
  });
  await commitJSONFiles(g.request, [R, P, H], plan('rec-2'), 'Plan', 4, cache);
  assert.deepEqual(g.file(P).concerts.map(c => c.id), ['rec-1', 'from-elsewhere', 'rec-2'],
    'the concurrent edit is kept: no stale version used');
  assert.deepEqual(g.file('data/artist-images.json'), { images: { a: 1 } });
  const retryReads = g.log.filter(c => c.endpoint.startsWith('contents/')).slice(3);
  assert.equal(retryReads.length, 3, 'every file is asked again at the new head');
  assert.ok(retryReads.every(c => c.endpoint.includes('ref=cx')));
  assert.equal(g.stats.publications, 2);
});

test('a cached version that no longer matches is replaced, never used', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  cache.files.set(P, { sha: 'f'.repeat(40), text: pretty({ meta: {}, concerts: [{ id: 'stale' }] }) });
  await commitJSONFiles(g.request, [R, P, H], plan('rec-1'), 'Plan', 4, cache);
  assert.deepEqual(g.file(P).concerts.map(c => c.id), ['rec-1']);
});

test('text whose sha does not match the server is not cached', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  const lying = async (endpoint, options) => {
    const res = await g.request(endpoint, options);
    return endpoint.startsWith('contents/') && res.sha ? { ...res, sha: 'a'.repeat(40) } : res;
  };
  await commitJSONFiles(lying, [R], files => { files[R].meta.x = 1; }, 'x', 4, cache);
  assert.equal(cache.files.get(R).sha, blobSha(g.text(R)), 'only our own write is cached');
  const c2 = createTransactionCache();
  await commitJSONFiles(lying, [R], () => {}, 'noop', 4, c2);
  assert.equal(c2.files.size, 0);
});

test('failed publication keeps main and caches nothing new', async () => {
  for (const at of ['git/trees', 'git/commits', 'git/refs/heads/main']) {
    const g = github(start());
    const cache = createTransactionCache();
    const before = g.text(P);
    const req = async (endpoint, options) => {
      if (endpoint === at) throw fail(500);
      return g.request(endpoint, options);
    };
    await assert.rejects(commitJSONFiles(req, [R, P, H], plan('rec-1'), 'Plan', 4, cache));
    assert.equal(g.text(P), before);
    assert.equal(g.stats.publications, 0);
    assert.equal(cache.files.get(P).sha, blobSha(before), 'cache still holds what is on main');
  }
});

test('repeated Interested makes no second commit', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  await commitJSONFiles(g.request, [R, P, H], plan('rec-1'), 'Plan', 4, cache);
  await commitJSONFiles(g.request, [R, P, H], plan('rec-1'), 'Plan', 4, cache);
  assert.equal(g.stats.publications, 1);
  assert.equal(g.file(P).concerts.length, 1);
});

test('a renamed branch is forgotten and read again', async () => {
  const g = github(start());
  const cache = createTransactionCache();
  await commitJSONFiles(g.request, [R], files => { files[R].meta.a = 1; }, 'a', 4, cache);
  g.rename('trunk');
  await commitJSONFiles(g.request, [R], files => { files[R].meta.b = 1; }, 'b', 4, cache);
  assert.equal(cache.branch, 'trunk');
  assert.equal(g.file(R).meta.b, 1);
});

test('planConcertRemote touches nothing when the concert is already planned', async () => {
  const app = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const source = ['plannedRecordFrom', 'planConcertRemote']
    .map(name => app.match(new RegExp('^(async )?function ' + name + '\\([\\s\\S]*?^}', 'm'))[0])
    .join('\n');
  const g = github({
    [R]: pretty({ meta: {}, concerts: [{ id: 'rec-9', artist: 'A', date: '2027-01-01', venue: 'V', city: 'C' }] }),
    [P]: pretty({ meta: { lastUpdated: 'then' }, concerts: [] }),
    [H]: pretty({ plannedIds: [], dismissedIds: [], dismissed: [] })
  });
  const cache = createTransactionCache();
  const context = vm.createContext({
    sameSearchConcert: (a, b) => a.id === b.id,
    mutate: (paths, apply, message) =>
      commitJSONFiles(g.request, paths, apply, message, 4, cache)
  });
  vm.runInContext(source + '\nthis.plan = planConcertRemote;', context);
  const rec = { id: 'rec-9', artist: 'A', date: '2027-01-01', venue: 'V', city: 'C' };
  await context.plan(rec);
  await context.plan(rec);
  assert.equal(g.stats.publications, 1, 'second Interested is a no-op');
  assert.equal(g.file(P).concerts.length, 1);
  assert.deepEqual(g.file(H).plannedIds, ['rec-9']);
});

// mutateJSONFiles with a stubbed fetch: headers, 304 handling and scoping.
function fetchStub(g) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    const endpoint = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/?/, '') + u.search;
    const inm = init.headers['If-None-Match'];
    seen.push({ owner: u.pathname.split('/')[2], endpoint, inm, cache: init.cache });
    try {
      const body = await g.request(endpoint, {
        method: init.method, body: init.body,
        ifNoneMatch: inm ? inm.replace(/"/g, '') : undefined
      });
      if (body.notModified) return { ok: false, status: 304, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => body };
    } catch (e) {
      return { ok: false, status: e.status || 500, json: async () => ({}) };
    }
  };
  return seen;
}

test('fetch layer sends a quoted If-None-Match and treats 304 as unchanged', async () => {
  clearTransactionCache();
  const g = github(start());
  const seen = fetchStub(g);
  const cfg = { owner: 'me', repo: 'concerts', token: 'token-a' };
  await mutateJSONFiles(cfg, [R, P, H], plan('rec-1'), 'Plan');
  await mutateJSONFiles(cfg, [R, P, H], plan('rec-2'), 'Plan');
  const second = seen.filter(s => s.endpoint.startsWith('contents/')).slice(3);
  assert.ok(second.every(s => /^"[0-9a-f]{40}"$/.test(s.inm)));
  assert.ok(seen.every(s => s.cache === 'no-store'));
  assert.equal(g.stats.notModified, 3);
  assert.deepEqual(g.file(P).concerts.map(c => c.id), ['rec-1', 'rec-2']);
});

test('cache is isolated per account and repository', async () => {
  clearTransactionCache();
  const g = github(start());
  const seen = fetchStub(g);
  const a = { owner: 'me', repo: 'concerts', token: 'token-a' };
  await mutateJSONFiles(a, [R], files => { files[R].meta.a = 1; }, 'a');
  for (const other of [
    { owner: 'me', repo: 'concerts', token: 'token-b' },
    { owner: 'someone', repo: 'concerts', token: 'token-a' },
    { owner: 'me', repo: 'other', token: 'token-a' }
  ]) {
    seen.length = 0;
    await mutateJSONFiles(other, [R], () => {}, 'noop');
    assert.equal(seen[0].endpoint, '', 'new scope reads the repository again');
    assert.ok(seen.every(s => !s.inm), 'no version from another scope is offered');
  }
  seen.length = 0;
  await mutateJSONFiles(a, [R], () => {}, 'noop');
  assert.equal(seen[0].endpoint, '', 'switching back starts clean: one scope kept');
});

test('cache lives only in memory', async () => {
  const src = await readFile(new URL('../js/github-transaction.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|caches\.|document\.cookie/);
});
