const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pin', {
  onInit: (cb) => ipcRenderer.once('pin-init', (_e, d) => cb(d)),
  onScale: (cb) => ipcRenderer.on('pin-scale', (_e, s) => cb(s)),
  onClosing: (cb) => ipcRenderer.on('pin-closing', () => cb()),
  onTrBusy: (cb) => ipcRenderer.on('pin-tr-busy', () => cb()),
  onTr: (cb) => ipcRenderer.on('pin-tr', (_e, d) => cb(d)),
  onTrShow: (cb) => ipcRenderer.on('pin-tr-show', (_e, on) => cb(on)),
  trToggle: () => ipcRenderer.send('pin-tr-toggle'),
  onText: (cb) => ipcRenderer.on('pin-text', (_e, d) => cb(d)),
  copyText: (text) => ipcRenderer.send('pin-copy-text', text),
  ready: (d) => ipcRenderer.send('pin-ready', d || {}),
  onShown: (cb) => ipcRenderer.once('pin-shown', (_e, d) => cb(d || {})),
  settle: () => ipcRenderer.invoke('pin-settle'),
  onSettled: (cb) => ipcRenderer.on('pin-settled', () => cb()),
  drag: (on) => ipcRenderer.send('pin-drag', on),
  wheel: (up, ox, oy) => ipcRenderer.send('pin-wheel', { up, ox, oy }),
  menu: () => ipcRenderer.send('pin-menu'),
  close: () => ipcRenderer.send('pin-close'),
})
