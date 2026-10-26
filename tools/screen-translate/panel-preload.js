const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vd', {
  onState: cb => ipcRenderer.on('sp-state', (_e, s) => cb(s)),       // { paused, text }
  onBg: cb => ipcRenderer.on('sp-bg', (_e, d) => cb(d)),             // 壁纸贴图 { dataURL }
  onGeo: cb => ipcRenderer.on('sp-geo', (_e, g) => cb(g)),           // { winPos, screenSize }
  onReveal: cb => ipcRenderer.on('sp-reveal', () => cb()),           // 显示出来了：播开场动画
  act: (type, extra = {}) => ipcRenderer.send('sp-action', { type, ...extra }),
});
