const $ = id => document.getElementById(id);
let s = {};
let spotifyError = '';

function renderSpotify() {
  const el = $('spotify');
  const pet = s.skinName || 'Yoda';
  if (s.spotifyConnected) {
    el.innerHTML = `<div class="ok">✓ Connected${s.spotifyUser ? ' as ' + escapeHtml(s.spotifyUser) : ''}.</div>
      <div class="muted">Click ${pet} to see what's playing, double-click for a random Liked Song.</div>
      <div style="margin-top:8px"><button id="disc">Disconnect</button></div>`;
    $('disc').onclick = async () => { s = await yoda.spotifyDisconnect(); render(); };
  } else {
    el.innerHTML = `<div style="margin-bottom:10px">Double-click ${pet} and ${s.he || 'she'} plays a random song from your Liked Songs.</div>
      <button class="primary big" id="conn">Connect Spotify 🎵</button>
      <div class="muted" style="text-align:center;margin-top:6px">Opens Spotify in your browser — log in and click Agree. That's it.</div>
      ${spotifyError ? `<div class="err" style="margin-top:8px">⚠️ ${escapeHtml(spotifyError)}</div>` : ''}`;
    $('conn').onclick = async () => {
      $('conn').textContent = 'Waiting for Spotify…'; $('conn').disabled = true;
      const r = await yoda.spotifyConnect();
      spotifyError = r.ok ? '' : r.error;
      s = await yoda.settings(); render();
    };
  }
  el.insertAdjacentHTML('beforeend', `<details><summary>Advanced</summary>
    <div class="muted" style="margin-top:6px">Use a different Spotify app (developer.spotify.com, Redirect URI <code>${s.redirectUri}</code>): paste its Client ID. Leave empty for the built-in Yoda app.</div>
    <input type="text" id="clientId" placeholder="Spotify Client ID" value="${escapeHtml(s.spotifyClientId || '')}" style="margin-top:6px"></details>`);
  $('clientId').onchange = async e => { s = await yoda.saveSettings({ spotifyClientId: e.target.value.trim() }); render(); };
}

function render() {
  const pet = s.skinName || 'Yoda';
  $('name').textContent = pet;
  $('face').src = `../assets/sprites/${s.skin === 'koton' ? 'koton' : 'yoda'}_sit.png`;
  document.querySelector('.sub').textContent = `Lives on your desktop, on top of your windows. Find ${s.he === 'he' ? 'him' : 'her'} by the clock (tray icon).`;
  renderSpotify();
  for (const id of ['meetingAlerts', 'wholeScreen', 'danceToMusic', 'startWithWindows']) $(id).checked = !!s[id];
  if (document.activeElement !== $('icalUrl')) $('icalUrl').value = s.icalUrl || '';
  document.querySelectorAll('#skins button').forEach(b => b.classList.toggle('sel', b.dataset.skin === s.skin));
  document.querySelectorAll('#sizes button').forEach(b => b.classList.toggle('sel', Number(b.dataset.size) === s.size));
  const him = s.he === 'he' ? 'him' : 'her';
  $('howto').innerHTML = [
    `Click ${pet}: what's playing on Spotify.`,
    `Double-click: ${s.he} jumps and plays one of your favourite songs.`,
    `Stroke ${him} with the mouse (move over ${him} while holding the button): petting ❤️.`,
    `Hold the mouse button and let go: menu (ball 🎾, treat 🦴, settings). Hold and move: carry ${him} anywhere.`,
    `5 minutes before a meeting ${s.he} barks and tells you what it is.`,
    `Right-click the paw icon by the clock to hide ${him}, switch pets or quit.`,
  ].map(x => '• ' + x).join('<br>');
}

function escapeHtml(t) { return String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

for (const id of ['meetingAlerts', 'wholeScreen', 'danceToMusic', 'startWithWindows']) {
  $(id).onchange = async e => { s = await yoda.saveSettings({ [id]: e.target.checked }); render(); };
}
$('icalUrl').onchange = async e => {
  $('calStatus').textContent = 'Checking…';
  s = await yoda.saveSettings({ icalUrl: e.target.value.trim() }); render();
};
$('testMeeting').onclick = () => yoda.testMeeting();
document.querySelectorAll('#skins button').forEach(b => b.onclick = async () => { s = await yoda.saveSettings({ skin: b.dataset.skin }); render(); });
document.querySelectorAll('#sizes button').forEach(b => b.onclick = async () => { s = await yoda.saveSettings({ size: Number(b.dataset.size) }); render(); });
yoda.onCalStatus(t => { $('calStatus').textContent = t; });

(async () => {
  s = await yoda.settings();
  render();
  $('calStatus').textContent = await yoda.calStatus();
})();
