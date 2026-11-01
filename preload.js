const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('glass', {
  geometry: () => ipcRenderer.invoke('geometry'),
  min: () => ipcRenderer.invoke('win-min'),
  max: () => ipcRenderer.invoke('win-max'),
  close: () => ipcRenderer.invoke('win-close'),
  bounds: () => ipcRenderer.invoke('win-bounds'),
  moveDragStart: () => ipcRenderer.send('move-drag-start'),
  resizeDragStart: (edge) => ipcRenderer.send('resize-drag-start', edge),
  onMaxState: (cb) => ipcRenderer.on('win-maxstate', (_e, on) => cb(on)),
  onDragActive: (cb) => ipcRenderer.on('drag-active', (_e, on) => cb(on)),
  onBackgroundSnapshot: (cb) => ipcRenderer.on('background-snapshot', (_e, dataURL) => cb(dataURL)),
})

contextBridge.exposeInMainWorld('toolbox', {
  list: () => ipcRenderer.invoke('toolbox-list'),
  toggle: (id) => ipcRenderer.invoke('toolbox-toggle', id),
  menuAction: (id, itemId) => ipcRenderer.invoke('toolbox-menu-action', id, itemId),
  run: (id) => ipcRenderer.invoke('toolbox-run', id),
  setHotkey: (id, accel) => ipcRenderer.invoke('toolbox-set-hotkey', id, accel),
  setOrder: (order) => ipcRenderer.invoke('toolbox-set-order', order),
  pauseHotkeys: (on) => ipcRenderer.invoke('toolbox-pause-hotkeys', on),
  getAutostart: () => ipcRenderer.invoke('toolbox-get-autostart'),
  setAutostart: (on) => ipcRenderer.invoke('toolbox-set-autostart', on),
  onState: (cb) => ipcRenderer.on('toolbox-state', (_e, payload) => cb(payload)),
})
