// Same-origin Vault auth state shared by Chrome tabs and the installed app.
// Local storage carries only synchronous UI hints and the sign-out revision.
// Credentials use IndexedDB: a renderer can read stale localStorage values
// even after the renderer that wrote them has released a Web Lock.
export const REMEMBERED_KEY = "lm_lde_owner_remembered";
export const STANDALONE_PENDING_KEY = "lm_lde_owner_pwa_pkce";
export const SIGNOUT_KEY = "lm_lde_owner_signout";

export function ownerCredentialStore(idb = globalThis.indexedDB) {
  if (!idb) return null;
  let opening;
  const open = () => opening ??= new Promise((resolve, reject) => {
    const request = idb.open("listening-mirror-owner-auth", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("credentials");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error); };
  });
  const transaction = async (mode, run) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("credentials", mode);
      const request = run(tx.objectStore("credentials"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    read: (key) => transaction("readonly", (store) => store.get(key)),
    write: (key, value) => transaction("readwrite", (store) => store.put(value, key)),
    remove: (key) => transaction("readwrite", (store) => store.delete(key)),
  };
}

export function createOwnerBrowserState(storage, credentials, locks, crypto, now) {
  const available = !!(storage && credentials && locks?.request && crypto?.randomUUID);
  const readHint = (key) => {
    try { return available ? JSON.parse(storage.getItem(key) || "null") : null; }
    catch { return null; }
  };
  const writeHint = (key, value) => storage.setItem(key, JSON.stringify(value));
  const removeHint = (key) => { try { storage.removeItem(key); } catch { /* storage disabled */ } };
  const revision = () => readHint(SIGNOUT_KEY);
  const valid = (record) => record?.revision === revision();
  const hint = (key) => {
    const record = readHint(key);
    return valid(record) ? record : null;
  };
  // Credential reads under the lock go to IndexedDB, never a renderer's hint.
  const read = async (key) => {
    const record = await credentials.read(key);
    return valid(record) ? record : null;
  };
  const remove = async (key) => {
    removeHint(key);
    await credentials.remove(key);
  };
  return {
    available,
    revision,
    lock: (run) => available ? locks.request("listening-mirror-owner-auth", run) : run(),
    remembered: () => hint(REMEMBERED_KEY),
    readRemembered: () => read(REMEMBERED_KEY),
    async remember(record) {
      const { id, userId, revision } = record;
      await credentials.write(REMEMBERED_KEY, record);
      writeHint(REMEMBERED_KEY, { id, userId, revision });
    },
    forget: () => remove(REMEMBERED_KEY),
    hasPending: () => hint(STANDALONE_PENDING_KEY)?.expiresAt > now(),
    async pending() {
      const record = await read(STANDALONE_PENDING_KEY);
      return record?.expiresAt > now() ? record : null;
    },
    async savePending(record) {
      const { id, expiresAt, revision } = record;
      await credentials.write(STANDALONE_PENDING_KEY, record);
      writeHint(STANDALONE_PENDING_KEY, { id, expiresAt, revision });
    },
    clearPending: () => remove(STANDALONE_PENDING_KEY),
    async sweepPending() {
      const record = await credentials.read(STANDALONE_PENDING_KEY);
      if (record && (!(record.expiresAt > now()) || !valid(record))) await remove(STANDALONE_PENDING_KEY);
    },
    // Publish before waiting for a refresh lock. The old records become
    // ineligible even if an interrupted exchange cannot be cleaned up yet.
    invalidate() { if (available) writeHint(SIGNOUT_KEY, crypto.randomUUID()); },
    async clearInvalidated() {
      for (const key of [REMEMBERED_KEY, STANDALONE_PENDING_KEY]) {
        const record = await credentials.read(key);
        if (record && !valid(record)) await remove(key);
      }
    },
    async signOut(previous, { force }) {
      const forgotten = {};
      for (const [name, key] of [["remembered", REMEMBERED_KEY], ["pending", STANDALONE_PENDING_KEY]]) {
        const record = await credentials.read(key);
        if (record?.revision === previous && (force || !valid(record))) {
          forgotten[name] = record;
          await remove(key);
        }
      }
      return forgotten;
    },
    newId: () => crypto.randomUUID(),
  };
}
