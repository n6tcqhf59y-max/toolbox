const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('mg', {
  onState: (cb) => ipcRenderer.on('mg-state', (_e, s) => cb(s)),
  onLevel: (cb) => ipcRenderer.on('mg-level', (_e, v) => cb(v)),
  onLeave: (cb) => ipcRenderer.on('mg-leave', () => cb()),
  act: (type, value) => ipcRenderer.send('mg-action', { type, value }),
})
