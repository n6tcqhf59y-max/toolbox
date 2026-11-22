const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ph', {
  list: () => ipcRenderer.invoke('ph-list'),
  onList: (cb) => ipcRenderer.on('ph-list', (_e, d) => cb(d)),
  open: (id) => ipcRenderer.send('ph-open', id),
  close: () => ipcRenderer.send('ph-close'),
})
