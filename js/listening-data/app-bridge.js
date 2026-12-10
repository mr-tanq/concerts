// app-bridge.js — how app.js reaches the LDE.6 listening-data layer. Loaded
// with a dynamic import ONLY when the LDE flag is on, so with the flag off
// (the default) none of the vault code is even loaded.

import { ownerAuth } from "../lde/owner-auth.js";
import { ownerClient } from "../lde/owner-client.js";
import { deviceAdmin } from "../lde/device-admin.js";
import { createLdeProvider } from "./lde-provider.js";
import { createListeningDataController } from "./index.js";

import { mountListeningHistory as mountHistoryView } from "./listening-history.js";

export { mountVaultSettings } from "./vault-settings.js";

/**
 * Self's "Listening history" (LDE.6c), bound to the shared owner session and
 * the reviewed owner client. `artworkFor` may only suggest images hosted on
 * this site; the view refuses any other origin and draws a monogram.
 */
export function mountListeningHistory(root, { el, esc, artworkFor }) {
  return mountHistoryView(root, { el, esc, artworkFor, client: ownerClient(), auth: ownerAuth(), origin: globalThis.location?.origin || null });
}

const MIN_REFRESH_MS = 5 * 60_000;

/** Finish a Magic Link sign-in in the tab that requested it (auth-callback.js found the code). */
export function completeVaultSignIn(code) {
  return ownerAuth().completeMagicLink(code);
}

/** The app's controller: the shared owner session, the reviewed client, the vault provider. */
export function createAppListeningData({ mode, onChange }) {
  const auth = ownerAuth();
  const client = ownerClient();
  const provider = createLdeProvider({ client, isSignedIn: () => auth.isSignedIn() });
  const controller = createListeningDataController({ mode, provider, auth, onChange });
  let lastRefresh = 0;
  // A link opened in another tab finishes here in the background: read the vault then.
  auth.onLinkResult((r) => { if (r.ok) { lastRefresh = Date.now(); client.invalidate(); void controller.refresh(); } });
  return Object.assign(controller, {
    auth,
    /** Companion history: pairing codes, paired phones, the ingestion switch (owner only). */
    devices: deviceAdmin(),
    /** Refresh when the page comes back, at most every five minutes. */
    maybeRefresh() {
      if (Date.now() - lastRefresh < MIN_REFRESH_MS) return;
      lastRefresh = Date.now();
      void controller.refresh();
    },
    async refreshNow() {
      lastRefresh = Date.now();
      client.invalidate();
      return controller.refresh();
    },
  });
}
