const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('lc', {
  onState: (cb) => ipcRenderer.on('lc-state', (_e, d) => cb(d)),
  setInteractive: (yes) => ipcRenderer.send('lc-interactive', !!yes),
  close: () => ipcRenderer.send('lc-close'),
  onActive: (cb) => ipcRenderer.on('lc-active', (_e, on) => cb(on)),
})
