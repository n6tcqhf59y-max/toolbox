const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('toast', {
  onSet: (cb) => ipcRenderer.on('toast-set', (_e, d) => cb(d)),
  onLeave: (cb) => ipcRenderer.on('toast-leave', () => cb()),
  click: () => ipcRenderer.send('toast-click'),
  action: (id) => ipcRenderer.send('toast-action', id),
  close: () => ipcRenderer.send('toast-close'),
})
