// 屏幕翻译的小部件：开着屏幕翻译时屏幕上方一块玻璃胶囊（和视频下载窗口 / 选字翻译输入台同一套 WebGL 玻璃 + 开场动画）。
//   开关 = 对当前屏幕开启 / 关闭翻译（关了识别和浮层都停掉，小部件还在，再点恢复）；✕ = 退出屏幕翻译这个工具。
//   按住拖动，位置记 userData/screen-translate-panel.json。窗口排除出截屏（不然会被 OCR 读进去）、不抢焦点。
//
// openPanel({ userData, log, exclude(win), onToggle(), onQuit() }) → { setState({ paused, text }), show(), destroy() }

const fs = require('fs');
const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const wallpaperBg = require('../../wallpaper-bg');

// 和 panel.html 里的一致：窗口四周透明边（放投影）、胶囊大小
const PAD = 32, BAR_W = 330, BAR_H = 56;

function openPanel({ userData, log = () => {}, exclude = () => {}, onToggle, onQuit }) {
  const posFile = path.join(userData, 'screen-translate-panel.json');
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(posFile, 'utf8')); } catch {}
  const W = BAR_W + PAD * 2, H = BAR_H + PAD * 2;
  let x, y;
  const okPos = saved && screen.getAllDisplays().some(d => {
    const b = d.workArea;
    return saved.x >= b.x - W / 2 && saved.x <= b.x + b.width - W / 2 && saved.y >= b.y - PAD && saved.y <= b.y + b.height - 60;
  });
  if (okPos) { x = saved.x; y = saved.y; }
  else { const wa = screen.getPrimaryDisplay().workArea; x = wa.x + Math.round((wa.width - W) / 2); y = wa.y + 8; }

  const win = new BrowserWindow({
    x, y, width: W, height: H, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false, thickFrame: false,
    title: '屏幕翻译', icon: path.join(__dirname, '..', '..', 'appicon.ico'),
    webPreferences: { preload: path.join(__dirname, 'panel-preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver', 1);   // 比翻译浮层（screen-saver）再高一层，免得被译文盖住
  win.loadFile(path.join(__dirname, 'panel.html'));
  const wcId = win.webContents.id;
  let loaded = false, wantShow = false, state = { paused: false, text: '' };

  let bgKey = '', lastGeo = '';
  function pushBg() {
    if (win.isDestroyed()) return;
    try {
      const v = wallpaperBg.getVirtual();
      if (v.key === bgKey) return;
      bgKey = v.key;
      win.webContents.send('sp-bg', { dataURL: v.dataURL });
    } catch (e) { log('小部件壁纸贴图失败：' + e.message); }
  }
  function pushGeo() {
    if (win.isDestroyed()) return;
    const v = wallpaperBg.winPosInVirtual(win, win.getBounds());
    const g = { winPos: v.winPos, screenSize: v.size };
    const k = JSON.stringify(g);
    if (k === lastGeo) return;
    lastGeo = k;
    win.webContents.send('sp-geo', g);
  }
  win.on('move', pushGeo);
  const onDisplay = () => { bgKey = ''; pushBg(); lastGeo = ''; pushGeo(); };
  screen.on('display-metrics-changed', onDisplay); screen.on('display-added', onDisplay); screen.on('display-removed', onDisplay);
  const bgTimer = setInterval(() => { if (!win.isDestroyed() && win.isVisible()) pushBg(); }, 5000);   // 换了壁纸跟着换

  function reveal() {
    if (win.isDestroyed() || !loaded) return;
    win.showInactive();
    exclude(win);   // 每次 show 后 Windows 会重置显示亲和性，要重设
    pushGeo();
    win.webContents.send('sp-reveal');
  }
  win.webContents.on('did-finish-load', () => {
    loaded = true; bgKey = ''; lastGeo = ''; pushBg(); pushGeo();
    win.webContents.send('sp-state', state);
    if (wantShow) reveal();
  });
  try { exclude(win); } catch {}

  // 拖动：主进程 8ms 跟鼠标
  let dragTimer = null;
  function drag(on) {
    clearInterval(dragTimer); dragTimer = null;
    if (win.isDestroyed()) return;
    if (!on) { const b = win.getBounds(); try { fs.writeFileSync(posFile, JSON.stringify({ x: b.x, y: b.y })); } catch {} return; }
    const c0 = screen.getCursorScreenPoint(), b0 = win.getBounds();
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return clearInterval(dragTimer);
      const c = screen.getCursorScreenPoint(), b = win.getBounds();
      win.setBounds({ x: b0.x + c.x - c0.x, y: b0.y + c.y - c0.y, width: b.width, height: b.height });
    }, 8);
  }

  const onAction = (e, a) => {
    if (e.sender.id !== wcId) return;
    switch (a.type) {
      case 'toggle': onToggle && onToggle(); break;
      case 'quit': onQuit && onQuit(); break;
      case 'drag': drag(!!a.value); break;
      case 'passthrough':
        // 关闭穿透时不能带 { forward: true }，否则 Windows 上点击不会恢复，开关和叉都点不了
        if (win.isDestroyed()) break;
        if (a.value) win.setIgnoreMouseEvents(true, { forward: true });
        else win.setIgnoreMouseEvents(false);
        break;
    }
  };
  ipcMain.on('sp-action', onAction);

  return {
    setState(s) {
      state = s;
      if (!win.isDestroyed() && loaded) win.webContents.send('sp-state', s);
    },
    show() { wantShow = true; reveal(); },
    keepTop() { if (!win.isDestroyed()) win.setAlwaysOnTop(true, 'screen-saver', 1); },
    destroy() {
      clearInterval(bgTimer); clearInterval(dragTimer);
      ipcMain.removeListener('sp-action', onAction);
      screen.removeListener('display-metrics-changed', onDisplay); screen.removeListener('display-added', onDisplay); screen.removeListener('display-removed', onDisplay);
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

module.exports = { openPanel };
