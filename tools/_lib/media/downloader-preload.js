const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('vd', {
  onState: (cb) => ipcRenderer.on('vd-state', (_e, s) => cb(s)),
  onToast: (cb) => ipcRenderer.on('vd-toast', (_e, t) => cb(t)),
  onBg: (cb) => ipcRenderer.on('vd-bg', (_e, d) => cb(d)),         // 壁纸贴图 { dataURL }
  onGeo: (cb) => ipcRenderer.on('vd-geo', (_e, g) => cb(g)),       // { winPos, screenSize }：窗口在整个桌面贴图里的物理位置
  onReveal: (cb) => ipcRenderer.on('vd-reveal', () => cb()),       // 窗口显示出来了：播开场动画
  act: (type, extra = {}) => ipcRenderer.send('vd-action', { type, ...extra }),
})
