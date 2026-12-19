// vault-settings.js — the Settings section for the LDE.6 preview: the flag,
// the owner sign-in (Supabase's default Magic Link with PKCE, separate from
// Spotify and the Companion), and the local dual-run report. Shown only when
// the flag is on.
// The report is rendered here, on request, and kept nowhere else.

import { writeLdeMode } from "./flags.js";
import { mountHistorySettings } from "./history-settings.js";
import { rankVaultCatalogue } from "./vault-concert-ranking.js";
import { sameSearchConcert } from "../concert-search-model.js";

const STATE_TEXT = {
  off: "Off.",
  unknown: "Not read yet.",
  signed_out: "Signed out. Sign in to view your listening history.",
  empty: "The vault is empty.",
  not_ready: "Listening statistics are not ready yet.",
  projecting: "Listening statistics are being updated.",
  stale: "Read. New listening waits for a rebuild; the projection shown is the last one.",
  ok: "Read.",
  error: "Listening statistics are unavailable. Try Refresh.",
};
const ERROR_TEXT = {
  bad_email: "That doesn't look like an email address.",
  bad_code: "Enter the code from the email.",
  rate_limited: "Too many attempts. Try again in a few minutes.",
  rejected: "That code was not accepted.",
  network: "No connection.",
  storage: "Sign-in storage is unavailable. Try again with Remember me off.",
  unsupported: "This browser can't create a secure sign-in link.",
  link_invalid: "That sign-in link was not accepted. Request a new one.",
  link_expired: "That sign-in request is more than an hour old. Request a new one.",
  no_request: "Request a sign-in link first.",
};
const LINK_SENT = "If this is the owner email, a link is on its way. Open it in Chrome on this device, then return to Listening Mirror.";

/**
 * @param {HTMLElement} box
 * @param {{ el, esc, data: ReturnType<import("./app-bridge.js").createAppListeningData>, reload?: () => void, loadComparisonSnapshot?: () => Promise<void> }} deps
 */
export function mountVaultSettings(box, { el, esc, data, reload = () => location.reload(), loadComparisonSnapshot }) {
  const { auth } = data;
  let email = "";
  let remember = false;
  // Companion history (pairing, devices, pause): mounted once, kept across redraws.
  const historyBox = el(`<div data-history></div>`);
  if (data.devices) mountHistorySettings(historyBox, { el, esc, admin: data.devices, auth });
  // A link opened in another tab signs this tab in in the background: redraw then.
  let note = null;
  const stopChange = auth.onChange(() => { if (!box.isConnected) return stopAll(); draw(); });
  const stopLink = auth.onLinkResult?.((r) => {
    if (!box.isConnected) return stopAll();
    note = r.ok ? { text: "Signed in from the email link.", bad: false } : { text: ERROR_TEXT[r.code] || "That sign-in link didn't work. Request a new one.", bad: true };
    draw();
  }) || (() => {});
  function stopAll() { stopChange(); stopLink(); }
  const draw = () => {
    const signedIn = auth.isSignedIn();
    const state = signedIn ? data.vaultState : "signed_out";
    box.innerHTML = "";
    box.appendChild(el(`
      <div>
        <p class="footnote">Sign in to view your up-to-date listening history.</p>
        <div class="explore-modes" role="radiogroup" aria-label="Listening Vault source">
          ${[["off", "Archived data (rollback)"], ["shadow", "Compare only"], ["lde", "Use the vault"]].map(([m, label]) =>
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
          ${data.mode === "lde" ? `<button type="button" class="plain-act" data-act="discovery-preview">Check new concert discovery</button><div data-discovery-preview role="status"></div>` : ""}
          <div data-history-slot></div>` : `
          <div class="field"><label for="vault-email">Owner email</label><input id="vault-email" type="email" autocomplete="email" value="${esc(email)}" /></div>
          ${auth.canRemember?.() ? `<p class="footnote"><label><input id="vault-remember" type="checkbox" ${remember ? "checked" : ""} /> Remember me on this device</label><br />Use only on a trusted personal device.</p>` : ""}
          <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
            <button type="button" class="plain-act is-primary" data-act="link">Email me a sign-in link</button>
          </div>
          ${auth.hasPendingLink?.() ? `<p class="footnote">Waiting for the email link. Open it, then return here.</p>` : ""}
          <details>
            <summary class="footnote">The email shows a 6-digit code instead?</summary>
            <div class="field"><label for="vault-code">Code</label><input id="vault-code" type="text" inputmode="numeric" autocomplete="one-time-code" /></div>
            <div class="act-row" style="padding-left:0;padding-right:0"><button type="button" class="plain-act" data-act="verify">Sign in with the code</button></div>
          </details>`}
        <p class="status" data-status role="status"></p>
      </div>`));
    box.querySelector("[data-history-slot]")?.replaceWith(historyBox);
    const status = box.querySelector("[data-status]");
    const fail = (e) => { status.textContent = ERROR_TEXT[e?.code] || "That didn't work."; status.className = "status bad"; };
    if (note) { status.textContent = note.text; status.className = note.bad ? "status bad" : "status"; note = null; }
    box.querySelector("#vault-remember")?.addEventListener("change", (ev) => { remember = ev.target.checked; });
    box.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", async () => {
      if (b.dataset.mode === data.mode) return;
      writeLdeMode(b.dataset.mode);
      if (b.dataset.mode === "off") await auth.signOut();
      reload();
    }));
    box.querySelector('[data-act="link"]')?.addEventListener("click", async (ev) => {
      const button = ev.currentTarget;
      email = box.querySelector("#vault-email").value.trim();
      button.disabled = true;
      try { await auth.requestLink(email, { remember }); status.textContent = LINK_SENT; status.className = "status"; }
      catch (e) { fail(e); }
      finally { button.disabled = false; }
    });
    box.querySelector('[data-act="verify"]')?.addEventListener("click", async () => {
      email = box.querySelector("#vault-email").value.trim();
      try { await auth.verifyCode(email, box.querySelector("#vault-code").value, { remember }); await data.refreshNow(); draw(); }
      catch (e) { fail(e); }
    });
    box.querySelector('[data-act="refresh"]')?.addEventListener("click", async () => { await data.refreshNow(); draw(); });
    box.querySelector('[data-act="signout"]')?.addEventListener("click", async () => { remember = false; await auth.signOut(); draw(); });
    box.querySelector('[data-act="report"]')?.addEventListener("click", async ev => {
      const button = ev.currentTarget, host = box.querySelector("[data-report]"), epoch = auth.epoch();
      const current = () => host.isConnected && auth.isSignedIn() && auth.epoch() === epoch;
      if (!current()) return;
      button.disabled = true;
      try {
        await loadComparisonSnapshot?.();
        if (current()) renderReport(host, data.report, { el, esc });
      } catch {
        if (current()) host.textContent = "The snapshot could not load. Try again.";
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    });
    box.querySelector('[data-act="discovery-preview"]')?.addEventListener("click",async ev=>{
      const button=ev.currentTarget,host=box.querySelector("[data-discovery-preview]"),view=data.view,epoch=auth.epoch();
      if(!auth.isSignedIn()||view?.sections?.timeline!=="lde"){host.textContent="The full listening timeline must finish loading first.";return;}
      const current=()=>host.isConnected&&auth.isSignedIn()&&auth.epoch()===epoch&&data.view===view;
      button.disabled=true;host.textContent="Checking the public concert catalogue…";
      try{
        const readPublic=async name=>{
          const response=await fetch(new URL("../../data/"+name,import.meta.url),{cache:"no-cache",credentials:"omit",signal:AbortSignal.timeout(20000)});
          if(!response.ok)throw Error("catalogue_unavailable");
          return response.json();
        };
        const [catalogue,config,legacy,similarity]=await Promise.all([readPublic("neutral-concert-catalogue.json"),readPublic("config.json"),readPublic("recommendations.json"),
          Promise.resolve().then(()=>data.similarityEntries()).then(entries=>Array.isArray(entries)?entries:null).catch(()=>null)]);
        if(!current()){if(host.isConnected)host.textContent="Listening data changed. Run the check again.";return;}
        const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Amsterdam",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
        const result=rankVaultCatalogue({catalogue,config,today,series:view.timeseries,similarityEntries:similarity||[]});
        const old=(legacy.concerts||[]).filter(c=>(c.endDate||c.date)>=today);
        const overlap=result.events.filter(c=>old.some(o=>sameSearchConcert(c,o))).length;
        host.replaceChildren(el(`<p class="footnote">${result.totalArtists} artists read · ${result.eligibleArtists} eligible · ${result.scanned} catalogue events · ${result.events.length} fresh matches · ${overlap} overlap with current recommendations.</p>`),
          el(`<p class="footnote">${result.complete?"Catalogue complete":"Catalogue still building; results are incomplete."} ${result.stale} stale entries excluded. Checked ${esc(result.generatedAt)}.</p>`));
        host.appendChild(el(`<p class="footnote">${similarity===null?"Similarity cache not available. Direct matches only.":`${similarity.length} fresh provider responses · ${result.events.filter(c=>c.match.matchedBy==="similar").length} similar-artist matches.`}</p>`));
        for(const c of result.events.slice(0,10))host.appendChild(el(`<p class="footnote"><b>${esc(c.festivalName||c.artist)}</b> · ${esc(c.date)} · ${esc(c.city)}${c.match.matchedBy==="similar"?` · Because you listen to ${esc(c.match.similarTo.join(", "))}`:""}</p>`));
      }catch{if(current())host.textContent="The new catalogue is not available yet. Try again after the daily scan.";}
      finally{if(button.isConnected)button.disabled=false;}
    });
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
