// Publish related JSON changes together; never use partial per-file writes.
//
// Speed without weakening the transaction:
// - The branch name is remembered for the session (one round trip less).
// - The base commit and the files are read in parallel (one round trip less).
// - A file read before (or written by us) is asked for with If-None-Match.
//   GitHub answers 304 only when the file at the commit being read has the
//   same git blob sha. The cache is keyed by that sha and holds only text whose
//   sha we computed ourselves, so a 304 means byte-identical content. A retry
//   after a conflict asks again at the new head, never reusing a version
//   without GitHub confirming it.
// The cache lives only in memory, for one account and repository at a time.
const BLOB_SHA = /^[0-9a-f]{40}$/;

export async function gitBlobSha(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode('blob ' + body.length + '\0');
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head);
  bytes.set(body, head.length);
  const digest = new Uint8Array(await subtle.digest('SHA-1', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export function createTransactionCache() {
  return { branch: null, files: new Map() };
}

async function remember(cache, path, sha, text) {
  if (!cache || !BLOB_SHA.test(sha || '')) return;
  if (await gitBlobSha(text) !== sha) {
    cache.files.delete(path);
    return;
  }
  cache.files.set(path, { sha, text });
}

export async function commitJSONFiles(request, paths, apply, message, attempts = 4, cache = null) {
  paths = [...new Set(paths)];
  if (!paths.length || paths.some(p => !/^data\/[a-z0-9-]+\.json$/i.test(p))) {
    throw new Error('Invalid data paths');
  }

  const cachedBranch = cache?.branch || null;
  let branch = cachedBranch;
  if (!branch) {
    const repo = await request('');
    if (!repo.default_branch) throw new Error('Missing repository branch');
    branch = repo.default_branch;
  }
  const ref = 'heads/' + branch.split('/').map(encodeURIComponent).join('/');

  const readFile = async (p, head) => {
    const known = cache?.files.get(p);
    const file = await request(
      'contents/' + p + '?ref=' + encodeURIComponent(head),
      known ? { ifNoneMatch: known.sha } : {}
    );
    if (file?.notModified) {
      if (!known) throw new Error('Could not read ' + p);
      return known.text;
    }
    if (file?.encoding !== 'base64' || typeof file.content !== 'string') {
      throw new Error('Could not read ' + p);
    }
    const bytes = Uint8Array.from(
      atob(file.content.replace(/\s/g, '')),
      c => c.charCodeAt(0)
    );
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    await remember(cache, p, file.sha, text);
    return text;
  };

  for (let attempt = 0; attempt < attempts; attempt++) {
    let head;
    try {
      head = (await request('git/ref/' + ref)).object?.sha;
    } catch (error) {
      // A renamed default branch: forget it once and ask the repository again.
      if (error.status === 404 && cachedBranch && attempt === 0) {
        cache.branch = null;
        return commitJSONFiles(request, paths, apply, message, attempts, cache);
      }
      throw error;
    }
    if (!head) throw new Error('Missing branch head');
    if (cache) cache.branch = branch;

    const files = Object.create(null);
    const before = Object.create(null);

    const [base] = await Promise.all([
      request('git/commits/' + head),
      ...paths.map(async p => {
        files[p] = JSON.parse(await readFile(p, head));
        before[p] = JSON.stringify(files[p]);
      })
    ]);
    if (!base?.tree?.sha) throw new Error('Missing base tree');

    const touched = apply(files) || paths;
    if (!Array.isArray(touched) || touched.some(p => !paths.includes(p))) {
      throw new Error('Invalid transaction result');
    }

    const tree = [...new Set(touched)]
      .filter(p => JSON.stringify(files[p]) !== before[p])
      .map(p => ({
        path: p,
        mode: '100644',
        type: 'blob',
        content: JSON.stringify(files[p], null, 2) + '\n'
      }));

    if (!tree.length) return files;

    const createdTree = await request('git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: base.tree.sha, tree })
    });
    if (!createdTree.sha) throw new Error('Missing prepared tree');

    const commit = await request('git/commits', {
      method: 'POST',
      body: JSON.stringify({
        message,
        tree: createdTree.sha,
        parents: [head]
      })
    });
    if (!commit.sha) throw new Error('Missing prepared commit');

    try {
      await request('git/refs/' + ref, {
        method: 'PATCH',
        body: JSON.stringify({ sha: commit.sha, force: false })
      });
    } catch (error) {
      if (![409, 422].includes(error.status) || attempt === attempts - 1) {
        throw error;
      }
      // Re-read all files at the new head and reapply the change.
      continue;
    }

    // Published: the next save can ask for these files with If-None-Match.
    if (cache) {
      await Promise.all(tree.map(async entry => {
        const sha = await gitBlobSha(entry.content);
        if (sha) cache.files.set(entry.path, { sha, text: entry.content });
        else cache.files.delete(entry.path);
      }));
    }
    return files;
  }

  throw new Error('Could not save the transaction');
}

// One in-memory cache, for the account and repository of the last save.
let scope = null;

async function scopeKey(config) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = new Uint8Array(await subtle.digest(
    'SHA-256', new TextEncoder().encode(String(config.token))
  ));
  return [
    String(config.owner).toLowerCase(),
    String(config.repo).toLowerCase(),
    Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')
  ].join('\n');
}

async function cacheFor(config) {
  const key = await scopeKey(config);
  if (!key) { scope = null; return null; }
  if (scope?.key !== key) scope = { key, cache: createTransactionCache() };
  return scope.cache;
}

export function clearTransactionCache() {
  scope = null;
}

// The GitHub REST call used by every save. Without a token (only in the
// browser check of conditional reads) it sends no Authorization header.
export function githubRequest(config) {
  const base = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

  return async (endpoint, options = {}) => {
    const { ifNoneMatch, ...init } = options;
    const conditional = BLOB_SHA.test(ifNoneMatch || '');
    const res = await fetch(base + (endpoint ? '/' + endpoint : ''), {
      ...init,
      cache: 'no-store',
      headers: {
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(conditional ? { 'If-None-Match': `"${ifNoneMatch}"` } : {})
      }
    });

    if (conditional && res.status === 304) return { notModified: true };

    if (!res.ok) {
      const error = new Error(
        `Could not save concert changes (GitHub ${res.status}).`
      );
      error.status = res.status;
      throw error;
    }

    return res.json();
  };
}

export async function mutateJSONFiles(config, paths, apply, message, attempts = 4) {
  if (!config?.token) throw new Error('Not connected to GitHub');
  return commitJSONFiles(
    githubRequest(config), paths, apply, message, attempts,
    await cacheFor(config)
  );
}
