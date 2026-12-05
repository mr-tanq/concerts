// Provider-independent listening signal; no writes to the listening snapshot.
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const PERMANENT_CODES = new Set([4, 9, 10, 26, 33]);
const TRANSIENT_CODES = new Set([11, 16, 29]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const normalized = name => name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

export async function lastfmFetchJson(url, maxAttempts = 4, {fetchImpl = fetch, wait = sleep} = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let error;
    try {
      const res = await fetchImpl(url, {signal: controller.signal, headers: {"User-Agent": "ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)"}});
      const json = await res.json().catch(() => null);
      const code = Number.isSafeInteger(json?.error) ? json.error : null;
      if (res.ok && json && !json.error) return json;
      error = new Error("Last.fm " + (res.ok ? "response" : "HTTP " + res.status) +
        (code === 33 ? ", error 33 (Pro required for API reads)" : code ? ", API error " + code : ""));
      error.providerCode = code;
      error.httpStatus = res.status;
      error.permanent = [401, 403].includes(res.status) || PERMANENT_CODES.has(code);
      error.retryable = !error.permanent && (RETRYABLE.has(res.status) || TRANSIENT_CODES.has(code));
      const raw = res.headers?.get("retry-after");
      if (raw) {
        const seconds = Number(raw);
        const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
        if (Number.isFinite(ms) && ms > 0) error.delay = Math.min(ms, 60000);
      }
    } catch (cause) {
      // Never print transport error URLs or provider-controlled text (may contain the key).
      error = new Error("Last.fm transport failure");
      error.retryable = true;
    } finally { clearTimeout(timeout); }
    if (!error.retryable || attempt === maxAttempts) throw error;
    await wait(error.delay ?? Math.round(1000 * 2 ** (attempt - 1) * (0.7 + Math.random() * 0.6)));
  }
  throw new Error("Last.fm request did not complete");
}

export function weightArtists(list) {
  if (!list.length) throw new Error("Empty listening signal");
  const maxPlay = Math.max(1, ...list.map(a => a.playcount));
  const maxRecent = Math.max(1, ...list.map(a => a.recentPlays));
  return list.map(a => ({...a, frequencyScore: a.playcount / maxPlay, recencyScore: a.recentPlays / maxRecent}));
}

export function snapshotSignal(snapshot, expectedUser) {
  const meta = snapshot?.meta;
  const fetchedAt = meta?.lastFetchedAt ?? meta?.lastUpdated;
  const counts = snapshot?.artistCounts?.overall;
  if (snapshot?.$schema !== "Listening Mirror Identity v1" ||
      typeof expectedUser !== "string" || !expectedUser.trim() ||
      typeof meta?.lastfmUser !== "string" || meta.lastfmUser.toLowerCase() !== expectedUser.toLowerCase() ||
      typeof fetchedAt !== "string" || !Number.isFinite(Date.parse(fetchedAt)) || Date.parse(fetchedAt) > Date.now() ||
      !Number.isSafeInteger(snapshot?.profile?.totalScrobbles) || snapshot.profile.totalScrobbles <= 0 ||
      !counts || typeof counts !== "object" || Array.isArray(counts))
    throw new Error("Missing, invalid or wrong-user listening snapshot");
  const entries = Object.entries(counts);
  if (!entries.length || entries.some(([name, count]) => !normalized(name) ||
      !Number.isSafeInteger(count) || count < 0))
    throw new Error("Invalid snapshot artist counts");
  const positive = entries.filter(([, count]) => count > 0);
  const sum = positive.reduce((n, [, count]) => n + count, 0);
  if (!positive.length || !Number.isSafeInteger(sum) || sum > snapshot.profile.totalScrobbles)
    throw new Error("Invalid snapshot listening totals");
  const names = new Map((Array.isArray(snapshot.topArtistsOverall) ? snapshot.topArtistsOverall : [])
    .filter(a => typeof a?.name === "string" && a.name.trim())
    .map(a => [normalized(a.name), a.name]));
  // The snapshot only stores 12 recent tracks, not the live 200-track window.
  // Never inflate or fabricate recency from that truncated list.
  const merged = new Map();
  for (const [name, count] of positive) {
    const key = normalized(name);
    merged.set(key, (merged.get(key) || 0) + count);
  }
  const signals = weightArtists([...merged].map(([key, playcount]) => ({
    name: names.get(key) ?? key, playcount, recentPlays: 0
  })));
  return {signals, source: "snapshot", fetchedAt, recencyAvailable: false,
    artistCountsComplete: meta.artistCountsComplete === true && !meta.artistCountsStale?.includes?.("overall")};
}

export async function resolveListeningSignal({loadLive, loadSnapshot, expectedUser, now = () => new Date().toISOString()}) {
  try {
    const signals = await loadLive();
    if (!Array.isArray(signals) || !signals.length) throw new Error("Empty live listening signal");
    return {signals, source: "live", fetchedAt: now(), recencyAvailable: true};
  } catch (error) {
    // Only numeric provider diagnostics; never raw provider messages or URLs.
    const reason = error?.providerCode === 33 ? "Last.fm error 33 (Pro required for API reads)" :
      Number.isSafeInteger(error?.httpStatus) ? "Last.fm HTTP " + error.httpStatus : "Live listening data unavailable";
    return {...snapshotSignal(await loadSnapshot(), expectedUser), providerFailure: reason};
  }
}
