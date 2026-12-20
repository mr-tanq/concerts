// app-bridge.js — how app.js reaches the LDE.6 listening-data layer. Loaded
// with a dynamic import ONLY when the LDE flag is on, so with the flag off
// (the default) none of the vault code is even loaded.

import { ownerAuth } from "../lde/owner-auth.js";
import { ownerClient } from "../lde/owner-client.js";
import { deviceAdmin } from "../lde/device-admin.js";
import { createLdeProvider } from "./lde-provider.js";
import { createListeningDataController } from "./index.js";
import { loadPrivateDiscovery, privateDeckState, searchPrivateLocation } from "./private-concert-discovery.js";

// The startup Vault read does not need the Settings or Companion history UIs.
export async function mountVaultSettings(root, options) {
  if (!root.isConnected) return;
  const { mountVaultSettings: mountSettingsView } = await import("./vault-settings.js");
  // The pane can close while the module is loading; do not attach owner
  // listeners or mount private settings into a detached pane.
  if (!root.isConnected) return;
  return mountSettingsView(root, options);
}

/**
 * Self's "Listening history" (LDE.6c), bound to the shared owner session and
 * the reviewed owner client. `artworkFor` may only suggest images hosted on
 * this site; the view refuses any other origin and draws a monogram.
 */
export async function mountListeningHistory(root, { el, esc, artworkFor, coverFor, playSong }) {
  const { mountListeningHistory: mountHistoryView } = await import("./listening-history.js");
  return mountHistoryView(root, { el, esc, artworkFor, coverFor, playSong, client: ownerClient(), auth: ownerAuth(), base: root.ownerDocument?.baseURI });
}

/**
 * Self's Wrapped (LDE.7): a year selector and a full-screen story player over
 * the owner's yearly documents. Same session and client as the history; only
 * images hosted on this site, otherwise a generated aura.
 */
export async function mountWrapped(root, { el, esc, artworkFor, coverFor, songFor, playSong, countryFor, home, live }) {
  // The early vault read must not wait for the full-screen story renderer.
  const { mountWrapped: mountWrappedView } = await import("./wrapped.js");
  return mountWrappedView(root, { el, esc, artworkFor, coverFor, songFor, playSong, countryFor, home, live, client: ownerClient(), auth: ownerAuth(), base: root.ownerDocument?.baseURI });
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
  const controller = createListeningDataController({ mode, provider, auth, onChange, vaultOnly: mode === "lde" });
  let lastRefresh = 0;
  // A link opened in another tab finishes here in the background: read the vault then.
  auth.onLinkResult((r) => { if (r.ok) { lastRefresh = Date.now(); client.invalidate(); void controller.refresh(); } });
  return Object.assign(controller, {
    auth,
    /** Companion history: pairing codes, paired phones, the ingestion switch (owner only). */
    devices: deviceAdmin(),
    similarityEntries: () => client.similarityEntries(),
    /** Setlist You Lived reading (LM 2.0), owner only; needs the approved read RPC. */
    tracksAround: (artists, night) => client.tracksAround(artists, night),
    /** Rankings for one period (Story: Time Machine, Track Journey, Year in Record). */
    top: (kind, period, limit) => client.top(kind, period, limit),
    hiddenSuggestions: () => client.hiddenSuggestions(),
    hideSuggestion: (id,date,hidden) => client.hideSuggestion(id,date,hidden),
    loadPrivateDiscovery(today) { return loadPrivateDiscovery(this,today); },
    privateDeckState,
    searchPrivateLocation(place,today) { return searchPrivateLocation(this,place,today); },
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
