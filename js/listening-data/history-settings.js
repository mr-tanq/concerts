// history-settings.js — "Companion history" in Settings (owner signed in to
// the vault): pair a phone, see and revoke paired phones, the emergency pause,
// and turning uploads on behind the activation gates. Every request goes
// through js/lde/device-admin.js; this module names no RPC.
//
// A pairing code is shown once, kept only in this closure, and cleared when
// it expires, when the owner signs out or changes, and when it is used up by
// a new code. Nothing here is written to storage or logged.

import { ACTIVATION_GATES, ENABLE_PHRASE, DELETE_PHRASE } from "../lde/device-admin.js";

const ERROR_TEXT = {
  bad_label: "Use 1–40 letters, digits, spaces, dots, dashes or underscores.",
  device_limit: "Five phones are paired already. Revoke one first.",
  gates_not_attested: "Tick every activation gate first.",
  confirmation_required: "Type the confirmation exactly as shown.",
  signed_out: "Sign in to the vault first.",
  superseded: "The session changed. Try again.",
  unauthorized: "The session expired. Sign in again.",
  not_owner: "This account is not the vault owner.",
  network: "No connection.",
  timeout: "No answer in time. Try again.",
};
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "never");

/**
 * @param {HTMLElement} box
 * @param {{ el, esc, admin: object, auth }} deps  admin: the app bridge's device admin
 */
export function mountHistorySettings(box, { el, esc, admin, auth }) {
  let state = null;     // last list() result, memory only
  let pairing = null;   // { code, expiresAt } shown once, memory only
  let expiryTimer = null;
  let message = "";
  let bad = false;

  const clearCode = () => { pairing = null; clearTimeout(expiryTimer); expiryTimer = null; };
  auth.onChange?.(() => { clearCode(); state = null; draw(); });

  const say = (text, isBad = false) => { message = text; bad = isBad; };
  const fail = (e) => say(ERROR_TEXT[e?.code] || "That didn't work.", true);

  async function load() {
    try { state = await admin.list(); } catch (e) { state = null; fail(e); }
    // Used (the phone paired) or expired on the server: stop showing it.
    if (pairing && state && !state.pairingCodeExpiresAt) clearCode();
    draw();
  }

  function draw() {
    if (!auth.isSignedIn()) { box.innerHTML = ""; return; }
    const on = state?.ingestEnabled === true;
    const active = (state?.devices || []).filter((d) => !d.revoked_at);
    box.innerHTML = "";
    box.appendChild(el(`
      <div>
        <p class="footnote"><b>Companion history.</b> The Android companion can upload the plays it records to your vault, in batches about every 6 hours, only when the battery is not low. Plays wait on the phone while offline and are never uploaded twice.</p>
        ${state ? `
          <p class="footnote" role="status">${on
            ? "<b>Uploads are ON.</b> The vault accepts plays from paired phones."
            : "<b>Uploads are OFF.</b> The vault refuses every upload."}</p>
          ${on ? `<div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act is-primary" data-h="pause">Pause uploads now</button></div>` : ""}
          ${(state.devices || []).map((d) => `
            <p class="footnote">${esc(d.label)}: ${d.revoked_at ? `revoked ${esc(when(d.revoked_at))}` : `paired ${esc(when(d.created_at))}`}; last upload ${esc(when(d.last_upload_at))}; ${Number(d.plays_accepted) || 0} plays accepted, ${Number(d.plays_duplicate) || 0} duplicates ignored, ${Number(d.plays_rejected) || 0} set aside
            ${d.revoked_at ? "" : ` <button type="button" class="plain-act" data-h="revoke" data-id="${esc(d.device_id)}">Revoke</button>`}</p>`).join("") || `<p class="footnote">No phone is paired.</p>`}
          ${pairing ? `
            <p class="footnote" role="status">Pairing code (single use, until ${esc(when(pairing.expiresAt))}): <b class="mono" data-code>${esc(pairing.code)}</b><br>Type it in the companion: Upload listening history → Pair. It is not shown again.</p>` : `
            <div class="field"><label for="h-label">Phone name</label><input id="h-label" type="text" maxlength="40" autocomplete="off" value="Phone" /></div>
            <div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act" data-h="code" ${active.length >= 5 ? "disabled" : ""}>Create a pairing code</button></div>`}
          ${on ? "" : `
            <details>
              <summary class="footnote">Turn uploads on…</summary>
              <p class="footnote">Only after every gate in docs/lde/HISTORY_SYNC_ACTIVATION.md. Pausing needs no confirmation and works at any time.</p>
              ${ACTIVATION_GATES.map((g) => `<label class="footnote" style="display:block"><input type="checkbox" data-gate="${esc(g.id)}" /> ${esc(g.text)}</label>`).join("")}
              <div class="field"><label for="h-enable">Type ${esc(ENABLE_PHRASE)}</label><input id="h-enable" type="text" autocomplete="off" /></div>
              <div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act" data-h="enable">Turn uploads on</button></div>
            </details>`}
          <details>
            <summary class="footnote">Delete uploaded companion history…</summary>
            <p class="footnote">Deletes every play the companion uploaded and turns uploads off. Imports are not touched. Plays still on the phone stay there.</p>
            <div class="field"><label for="h-delete">Type ${esc(DELETE_PHRASE)}</label><input id="h-delete" type="text" autocomplete="off" /></div>
            <div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act" data-h="delete">Delete</button></div>
          </details>` : `<p class="footnote">Not read yet.</p>`}
        <div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act" data-h="load">${state ? "Refresh" : "Show paired phones"}</button></div>
        <p class="status ${bad ? "bad" : ""}" role="status">${esc(message)}</p>
      </div>`));

    const q = (s) => box.querySelector(s);
    const act = (sel, fn) => box.querySelectorAll(sel).forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { await fn(b); } catch (e) { fail(e); }
      await load();
    }));
    act('[data-h="load"]', async () => { say(""); });
    act('[data-h="pause"]', async () => { await admin.pause(); say("Uploads paused. The vault refuses every upload until you turn them on again."); });
    act('[data-h="revoke"]', async (b) => { await admin.revoke(b.dataset.id); say("Revoked. That phone can no longer upload."); });
    act('[data-h="code"]', async () => {
      clearCode();
      const p = await admin.pairingCode(q("#h-label").value);
      pairing = p;
      expiryTimer = setTimeout(() => { clearCode(); draw(); }, Math.max(0, Date.parse(p.expiresAt) - Date.now()));
      say("");
    });
    act('[data-h="enable"]', async () => {
      const attested = [...box.querySelectorAll("[data-gate]")].filter((c) => c.checked).map((c) => c.dataset.gate);
      await admin.enable({ attested, phrase: q("#h-enable").value });
      say("Uploads are on. Turn uploads on in the companion too; verify with the activation runbook.");
    });
    act('[data-h="delete"]', async () => {
      const r = await admin.deleteHistory(q("#h-delete").value, { onProgress: (n) => say(`Deleting… ${n} plays so far.`) });
      say(r.done ? `Deleted ${r.deleted} uploaded plays. Uploads are off.` : `Deleted ${r.deleted} so far; run it again to finish.`);
    });
  }

  draw();
}
