// Auth state shared by Chrome tabs and the installed app in the same profile.
// This module stores auth credentials only. It never sees vault responses.
export const REMEMBERED_KEY = "lm_lde_owner_remembered";
export const STANDALONE_PENDING_KEY = "lm_lde_owner_pwa_pkce";
export const SIGNOUT_KEY = "lm_lde_owner_signout";

export function createOwnerBrowserState(storage, locks, crypto, now) {
  const available = !!(storage && locks?.request && crypto?.randomUUID);
  const read = (key) => {
    try { return available ? JSON.parse(storage.getItem(key) || "null") : null; }
    catch { return null; }
  };
  const write = (key, value) => storage.setItem(key, JSON.stringify(value));
  const remove = (key) => { try { storage.removeItem(key); } catch { /* storage disabled */ } };
  const revision = () => read(SIGNOUT_KEY);
  const current = (key) => {
    const record = read(key);
    return record?.revision === revision() ? record : null;
  };
  return {
    available,
    revision,
    lock: (run) => available ? locks.request("listening-mirror-owner-auth", run) : run(),
    remembered() {
      const record = current(REMEMBERED_KEY);
      return record?.id && record.userId && record.refreshToken ? record : null;
    },
    remember: (record) => write(REMEMBERED_KEY, record),
    forget: () => remove(REMEMBERED_KEY),
    pending() {
      const record = current(STANDALONE_PENDING_KEY);
      return record?.id && record.verifier && record.expiresAt > now() ? record : null;
    },
    savePending: (record) => write(STANDALONE_PENDING_KEY, record),
    clearPending: () => remove(STANDALONE_PENDING_KEY),
    sweepPending() {
      const record = read(STANDALONE_PENDING_KEY);
      if (record && (!(record.expiresAt > now()) || record.revision !== revision())) remove(STANDALONE_PENDING_KEY);
    },
    // Publish before waiting for a refresh lock. Old records immediately become
    // ineligible, even if a different tab is suspended or an exchange returns late.
    invalidate() { if (available) write(SIGNOUT_KEY, crypto.randomUUID()); },
    clearInvalidated() {
      if (read(REMEMBERED_KEY)?.revision !== revision()) remove(REMEMBERED_KEY);
      if (read(STANDALONE_PENDING_KEY)?.revision !== revision()) remove(STANDALONE_PENDING_KEY);
    },
    newId: () => crypto.randomUUID(),
  };
}
