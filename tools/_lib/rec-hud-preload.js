const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('hud', {
  stop: () => ipcRenderer.send('rec-hud-stop'),
  pause: () => ipcRenderer.send('rec-hud-pause'),
  onState: (cb) => ipcRenderer.on('rec-hud-state', (_e, s) => cb(s)),
  onStopping: (cb) => ipcRenderer.on('rec-hud-stopping', () => cb()),
  onLevel: (cb) => ipcRenderer.on('rec-hud-level', (_e, v) => cb(v)),
  drag: (on) => ipcRenderer.send('rec-hud-drag', !!on),
})
