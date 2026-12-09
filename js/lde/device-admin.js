// device-admin.js — the owner's controls for Companion history sync (LDE.4b):
// pairing codes, the device list, revoking a phone, the ingestion switch and
// deleting uploaded history. THE ONLY module of the public site allowed to
// name an LDE device RPC (enforced by scripts/lde-privacy-guard.test.mjs).
//
// Rules, all deliberate:
//   * owner-only: every request carries the owner session's bearer token from
//     owner-auth.js and nothing else; without a session nothing is sent. The
//     server checks the owner again (lde._owner()) on every call;
//   * a closed allowlist of the five owner RPCs. The phone's own pairing and
//     upload RPCs are never named here: the web app cannot pair itself or
//     upload plays;
//   * nothing is persisted or cached: fetch with cache "no-store" and
//     credentials "omit", no storage API. A pairing code is returned to the
//     caller once and kept nowhere by this module;
//   * session-bound: a response is used only if the owner session is
//     unchanged since the request started. A pairing code that arrives after
//     a sign-out or a new sign-in is discarded ("superseded");
//   * turning ingestion ON is refused locally, before any request, unless
//     every activation gate is attested and the exact confirmation phrase is
//     typed. Turning it OFF (the emergency pause) needs nothing and is never
//     blocked by this module;
//   * nothing is logged: errors carry a code only, never a response body.

import { RELAY_URL, RELAY_ANON_KEY } from "../relay-config.js";
import { ownerAuth } from "./owner-auth.js";

export const DEVICE_ADMIN_RPCS = Object.freeze([
  "lde_device_list",
  "lde_device_pairing_code",
  "lde_device_revoke",
  "lde_device_ingest_set",
  "lde_device_delete_history",
]);
const ALLOWED = new Set(DEVICE_ADMIN_RPCS);

/** The server's confirmation phrases (LDE.4b migration). */
export const ENABLE_PHRASE = "ENABLE COMPANION HISTORY UPLOADS";
export const DELETE_PHRASE = "delete companion";

/**
 * What the owner attests before turning ingestion on: gates G1 to G6 of
 * docs/lde/HISTORY_SYNC_ACTIVATION.md. G7 (the 7-day soak) follows activation.
 */
export const ACTIVATION_GATES = Object.freeze([
  { id: "device_validation", text: "Real-device recorder and battery validation is done and recorded (COMPANION_BATTERY.md §5 R1–R7, COMPANION_RECORDER.md §8)." },
  { id: "backup", text: "A fresh encrypted backup was taken and verified today." },
  { id: "deployment", text: "lde-deploy-verify.sql reports every check ok on production." },
  { id: "provider", text: "I confirmed the storage-provider items (HISTORY_SYNC.md §7)." },
  { id: "approval", text: "I approve continuous Companion history collection for my own account." },
  { id: "install", text: "The activation candidate is installed and updated the existing app (or the recorder was exported first)." },
]);

const LABEL_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DeviceAdminError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * @param {{ auth?: ReturnType<typeof ownerAuth>, fetch?: typeof fetch, url?: string, anonKey?: string,
 *           timeoutMs?: number, maxDeleteRounds?: number }} [opts]
 */
export function createDeviceAdmin({
  auth = ownerAuth(),
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
  url = RELAY_URL,
  anonKey = RELAY_ANON_KEY,
  timeoutMs = 12_000,
  maxDeleteRounds = 500,
} = {}) {
  const epochOf = () => (typeof auth.epoch === "function" ? auth.epoch() : auth.ownerId());

  async function rpc(fn, args) {
    if (!ALLOWED.has(fn)) throw new DeviceAdminError("rpc_not_allowed");
    const ownerId = auth.ownerId();
    if (!ownerId) throw new DeviceAdminError("signed_out");
    const epoch = epochOf();
    const token = await auth.getAccessToken().catch((e) => { throw new DeviceAdminError(e.code || "auth"); });
    if (epochOf() !== epoch) throw new DeviceAdminError("superseded");
    if (!token) throw new DeviceAdminError("signed_out");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(`${url}/rest/v1/rpc/${fn}`, {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
      });
    } catch {
      throw new DeviceAdminError(ctrl.signal.aborted ? "timeout" : "network");
    } finally { clearTimeout(timer); }
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const code = /^lde_[a-z_]+$/.test(body?.message || "") ? body.message.slice(4) : res.status === 401 ? "unauthorized" : `http_${res.status}`;
      throw new DeviceAdminError(code);
    }
    const value = await res.json();
    if (epochOf() !== epoch || auth.ownerId() !== ownerId) throw new DeviceAdminError("superseded");
    return value;
  }

  return {
    /** Ingestion state, the pending pairing code's expiry (never the code) and every paired device. */
    async list() {
      const v = await rpc("lde_device_list", {});
      return {
        ingestEnabled: v?.ingest_enabled === true,
        pairingCodeExpiresAt: v?.pairing_code_expires_at || null,
        devices: Array.isArray(v?.devices) ? v.devices : [],
      };
    },
    /** A one-time pairing code (10 minutes, single use) for a phone labelled `label`. Returned once, stored nowhere. */
    async pairingCode(label) {
      const l = String(label ?? "").trim();
      if (!LABEL_RE.test(l)) throw new DeviceAdminError("bad_label");
      const v = await rpc("lde_device_pairing_code", { p_label: l });
      if (typeof v?.code !== "string" || !v?.expires_at) throw new DeviceAdminError("bad_response");
      return { code: v.code, expiresAt: v.expires_at };
    },
    /** Stop one phone's uploads at once. Deletes no data. */
    async revoke(deviceId) {
      if (!UUID_RE.test(String(deviceId ?? ""))) throw new DeviceAdminError("bad_device");
      return rpc("lde_device_revoke", { p_device: deviceId });
    },
    /** Emergency pause: the Vault refuses every upload from now on. No confirmation, never blocked here. */
    async pause() {
      return rpc("lde_device_ingest_set", { p_enabled: false, p_confirm: null });
    },
    /**
     * Turn ingestion on. Refused before any request unless every gate in
     * ACTIVATION_GATES is attested and `phrase` is exactly ENABLE_PHRASE.
     */
    async enable({ attested = [], phrase = "" } = {}) {
      const ok = new Set(attested);
      if (!ACTIVATION_GATES.every((g) => ok.has(g.id))) throw new DeviceAdminError("gates_not_attested");
      if (phrase !== ENABLE_PHRASE) throw new DeviceAdminError("confirmation_required");
      return rpc("lde_device_ingest_set", { p_enabled: true, p_confirm: ENABLE_PHRASE });
    },
    /**
     * Delete every Companion-uploaded play (the server also turns ingestion
     * off). Bounded per call, so it repeats until done.
     */
    async deleteHistory(phrase, { onProgress = () => {} } = {}) {
      if (phrase !== DELETE_PHRASE) throw new DeviceAdminError("confirmation_required");
      let deleted = 0;
      for (let round = 0; round < maxDeleteRounds; round++) {
        const v = await rpc("lde_device_delete_history", { p_confirm: DELETE_PHRASE, p_max_rows: 20000 });
        deleted += Number(v?.deleted) || 0;
        onProgress(deleted);
        if (v?.done === true) return { done: true, deleted, needsRebuild: v.needs_rebuild === true };
      }
      return { done: false, deleted, needsRebuild: false };
    },
  };
}

let shared = null;
/** The app's single device admin (bound to the app's owner session). */
export function deviceAdmin() {
  if (!shared) shared = createDeviceAdmin();
  return shared;
}
