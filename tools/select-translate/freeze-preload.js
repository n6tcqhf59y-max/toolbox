const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('st', {
  onInit: (cb) => ipcRenderer.once('st-init', (_e, d) => cb(d)),
  onBg: (cb) => ipcRenderer.on('st-bg', (_e, d) => cb(d)),
  onOcr: (cb) => ipcRenderer.on('st-ocr', (_e, d) => cb(d)),
  onEsc: (cb) => ipcRenderer.on('st-esc', () => cb()),
  onRevealed: (cb) => ipcRenderer.once('st-revealed', () => cb()),
  painted: () => ipcRenderer.send('st-freeze-painted'),
  exit: () => ipcRenderer.send('st-freeze-exit'),
  passthrough: (on) => ipcRenderer.send('st-passthrough', on),
  select: (on) => ipcRenderer.send('st-select', on),
  translate: (text, to) => ipcRenderer.invoke('st-translate', { text, to }),
  speak: (text, lang) => ipcRenderer.invoke('st-speak', { text, lang }),
  copy: (text) => ipcRenderer.send('st-copy', text),
})
