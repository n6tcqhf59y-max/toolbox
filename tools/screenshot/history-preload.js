const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ph', {
  list: () => ipcRenderer.invoke('ph-list'),
  onList: (cb) => ipcRenderer.on('ph-list', (_e, d) => cb(d)),
  open: (id, origin) => ipcRenderer.send('ph-open', id, origin || null),
  close: () => ipcRenderer.send('ph-close'),
  onBg: (cb) => ipcRenderer.on('ph-bg', (_e, d) => cb(d)),
  onGeo: (cb) => ipcRenderer.on('ph-geo', (_e, g) => cb(g)),
  onReveal: (cb) => ipcRenderer.on('ph-reveal', () => cb()),
  onThumb: (cb) => ipcRenderer.on('ph-thumb', (_e, d) => cb(d || {})),
  onMax: (cb) => ipcRenderer.on('ph-maxstate', (_e, on) => cb(!!on)),
  act: (type, extra = {}) => ipcRenderer.send('ph-action', { type, ...extra }),
})
