const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('lb', {
  chunk: (f32) => ipcRenderer.send('lb-chunk', f32),
  state: (st) => ipcRenderer.send('lb-state', st),
  level: (v) => ipcRenderer.send('lb-level', v),
  onMicMix: (cb) => ipcRenderer.on('lb-mic-mix', (_e, on) => cb(on)),
})
