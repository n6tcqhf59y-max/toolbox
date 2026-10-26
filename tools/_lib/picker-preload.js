const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('picker', {
  onInit: (cb) => ipcRenderer.once('picker-init', (_e, data) => cb(data)),
  painted: () => ipcRenderer.send('picker-painted'),
  onKey: (cb) => ipcRenderer.on('picker-key', (_e, id) => cb(id)),
  onRevealed: (cb) => ipcRenderer.on('picker-revealed', () => cb()),
  onCancel: (cb) => ipcRenderer.on('picker-cancel', () => cb()),
  alive: () => ipcRenderer.send('picker-alive'),
  done: (res) => ipcRenderer.send('picker-done', res),
})
