// The only bridge between the pages and the app.
const { contextBridge, ipcRenderer } = require('electron');
const on = ch => cb => ipcRenderer.on(ch, (_e, d) => cb(d));
contextBridge.exposeInMainWorld('yoda', {
  setClickable: on => ipcRenderer.send('set-clickable', !!on),
  settings: () => ipcRenderer.invoke('settings'),
  saveSettings: p => ipcRenderer.invoke('save-settings', p),
  spotifyConnect: () => ipcRenderer.invoke('spotify-connect'),
  spotifyDisconnect: () => ipcRenderer.invoke('spotify-disconnect'),
  playFavorite: () => ipcRenderer.invoke('play-favorite'),
  music: () => ipcRenderer.invoke('music'),
  sprites: () => ipcRenderer.invoke('sprites'),
  calStatus: () => ipcRenderer.invoke('cal-status'),
  testMeeting: () => ipcRenderer.invoke('test-meeting'),
  openSettings: () => ipcRenderer.send('open-settings'),
  openCalendar: () => ipcRenderer.send('open-calendar'),
  hidePet: () => ipcRenderer.send('hide-pet'),
  onSettings: on('settings'),
  onMusic: on('music'),
  onMeeting: on('meeting'),
  onGreet: on('greet'),
  onCalStatus: on('cal-status'),
});
