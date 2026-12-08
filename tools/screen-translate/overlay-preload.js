const { contextBridge, ipcRenderer } = require('electron');
const { hoverFeedback } = require('./hover');
contextBridge.exposeInMainWorld('st', {
  onBlocks: cb => ipcRenderer.on('st-blocks', (_e, list) => cb(list)),
  onHold: cb => ipcRenderer.on('st-hold', (_e, h) => cb(h)),
  onFocus: cb => ipcRenderer.on('st-focus', (_e, f) => cb(f)),
  // 命中判断在主世界调这个纯函数。空白坐标返回空 hint，页面不得自己补「正在翻译」。
  hover: (blocks, x, y) => hoverFeedback(blocks, x, y),
});
