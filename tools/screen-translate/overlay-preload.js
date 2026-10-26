const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('st', {
  onBlocks: cb => ipcRenderer.on('st-blocks', (_e, list) => cb(list)),
  onHold: cb => ipcRenderer.on('st-hold', (_e, h) => cb(h)),
});
