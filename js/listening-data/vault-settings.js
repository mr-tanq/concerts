// vault-settings.js — the Settings section for the LDE.6 preview: the flag,
// the owner sign-in (email one-time code, separate from Spotify and the
// Companion), and the local dual-run report. Shown only when the flag is on.
// The report is rendered here, on request, and kept nowhere else.

import { writeLdeMode } from "./flags.js";
import { mountHistorySettings } from "./history-settings.js";

const STATE_TEXT = {
  off: "Off.",
  unknown: "Not read yet.",
  signed_out: "Signed out: Self shows the public snapshot.",
  empty: "The vault is empty: Self shows the public snapshot.",
  not_ready: "No finished projection yet: Self shows the public snapshot.",
  projecting: "A projection is running: Self shows the public snapshot for now.",
  stale: "Read. New listening waits for a rebuild; the projection shown is the last one.",
  ok: "Read.",
  error: "Could not be read: Self shows the public snapshot.",
};
const ERROR_TEXT = {
  bad_email: "That doesn't look like an email address.",
  bad_code: "Enter the code from the email.",
  rate_limited: "Too many attempts. Try again in a few minutes.",
  rejected: "That code was not accepted.",
  network: "No connection.",
};

/**
 * @param {HTMLElement} box
 * @param {{ el, esc, data: ReturnType<import("./app-bridge.js").createAppListeningData>, reload?: () => void }} deps
 */
export function mountVaultSettings(box, { el, esc, data, reload = () => location.reload() }) {
  const { auth } = data;
  let email = "";
  // Companion history (pairing, devices, pause): mounted once, kept across redraws.
  const historyBox = el(`<div data-history></div>`);
  if (data.devices) mountHistorySettings(historyBox, { el, esc, admin: data.devices, auth });
  const draw = () => {
    const signedIn = auth.isSignedIn();
    const state = signedIn ? data.vaultState : "signed_out";
    box.innerHTML = "";
    box.appendChild(el(`
      <div>
        <p class="footnote">Preview. Self can read your private Listening Vault instead of the public snapshot. Sign-in is separate from Spotify and the Android companion, lasts for this tab only, and nothing read from the vault is stored on this device.</p>
        <div class="explore-modes" role="radiogroup" aria-label="Listening Vault preview">
          ${[["off", "Off"], ["shadow", "Compare only"], ["lde", "Use the vault"]].map(([m, label]) =>
            `<button type="button" class="explore-mode ${data.mode === m ? "on" : ""}" role="radio" aria-checked="${data.mode === m}" data-mode="${m}">${label}</button>`).join("")}
        </div>
        ${signedIn ? `
          <p class="settings-connected"><span class="settings-ok" aria-hidden="true"></span>Signed in to the vault</p>
          <p class="footnote" role="status">${esc(STATE_TEXT[state] || STATE_TEXT.unknown)}</p>
          ${data.qualityNotes.map((n) => `<p class="footnote">${esc(n)}</p>`).join("")}
          <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
            <button type="button" class="plain-act" data-act="refresh">Refresh</button>
            <button type="button" class="plain-act" data-act="report">Compare with the snapshot</button>
            <button type="button" class="plain-act" data-act="signout">Sign out</button>
          </div>
          <div data-report></div>
          <div data-history-slot></div>` : `
          <div class="field"><label for="vault-email">Owner email</label><input id="vault-email" type="email" autocomplete="email" value="${esc(email)}" /></div>
          <div class="field"><label for="vault-code">Code</label><input id="vault-code" type="text" inputmode="numeric" autocomplete="one-time-code" /></div>
          <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
            <button type="button" class="plain-act" data-act="send">Email me a code</button>
            <button type="button" class="plain-act is-primary" data-act="verify">Sign in</button>
          </div>`}
        <p class="status" data-status role="status"></p>
      </div>`));
    box.querySelector("[data-history-slot]")?.replaceWith(historyBox);
    const status = box.querySelector("[data-status]");
    const fail = (e) => { status.textContent = ERROR_TEXT[e?.code] || "That didn't work."; status.className = "status bad"; };
    box.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.mode === data.mode) return;
      writeLdeMode(b.dataset.mode);
      if (b.dataset.mode === "off") void auth.signOut();
      reload();
    }));
    box.querySelector('[data-act="send"]')?.addEventListener("click", async () => {
      email = box.querySelector("#vault-email").value.trim();
      try { await auth.requestCode(email); status.textContent = "If that is the owner's address, a code is on its way."; status.className = "status"; }
      catch (e) { fail(e); }
    });
    box.querySelector('[data-act="verify"]')?.addEventListener("click", async () => {
      email = box.querySelector("#vault-email").value.trim();
      try { await auth.verifyCode(email, box.querySelector("#vault-code").value); await data.refreshNow(); draw(); }
      catch (e) { fail(e); }
    });
    box.querySelector('[data-act="refresh"]')?.addEventListener("click", async () => { await data.refreshNow(); draw(); });
    box.querySelector('[data-act="signout"]')?.addEventListener("click", async () => { await auth.signOut(); draw(); });
    box.querySelector('[data-act="report"]')?.addEventListener("click", () => renderReport(box.querySelector("[data-report]"), data.report, { el, esc }));
  };
  draw();
}

const VERDICT = { match: "matches", differs: "differs", incomplete: "incomplete (a truncated ranking or top-40 snapshot week: missing values are unknown, not zero)", not_comparable: "not comparable yet" };

// Weekly comparison summary (LDE.6b): counts only, no artist names inline.
function weeklyDetail(d) {
  if (!d || d.weeksCompared === undefined || !Array.isArray(d.rows)) return "";
  const sum = (k) => d.rows.reduce((a, r) => a + (r[k] || 0), 0);
  return ` (${d.weeksCompared} weeks compared, ${d.weeksNotInVault} not covered by the vault; artist-weeks: ${sum("match")} match, ${sum("differs")} differ, ${sum("unknown")} unknown)`;
}

function renderReport(host, report, { el, esc }) {
  host.innerHTML = "";
  if (!report) { host.appendChild(el(`<p class="footnote">Nothing to compare yet.</p>`)); return; }
  host.appendChild(el(`
    <div>
      <p class="footnote"><b>${report.overall === "not_established" ? "Parity not established" : report.overall === "unavailable" ? "No comparison" : esc(report.overall)}.</b> ${esc(report.claim)}</p>
      ${report.note ? `<p class="footnote">${esc(report.note)}</p>` : ""}
      ${report.checks.map((c) => `
        <p class="footnote"><b>${esc(c.title)}</b>: ${esc(VERDICT[c.verdict] || c.verdict)}${c.detail?.snapshot !== undefined && c.detail?.vault !== undefined ? ` (snapshot ${esc(String(c.detail.snapshot))}, vault ${esc(String(c.detail.vault))})` : ""}${c.detail?.shared !== undefined ? ` (${c.detail.shared} of ${c.detail.of} shared)` : ""}${c.id === "weekly_artist_counts" ? esc(weeklyDetail(c.detail)) : ""}${c.reason ? `<br>${esc(c.reason)}` : ""}</p>`).join("")}
      <p class="footnote">Computed on this device and kept only until you leave or sign out.</p>
    </div>`));
}
