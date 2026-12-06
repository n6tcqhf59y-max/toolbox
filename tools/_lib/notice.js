// 屏幕正上方居中的"胶囊"提示：从顶上掉下来、打勾、停一会儿再收回去。
// 用在每次复制成功（截图 / 钉图 / 动图 / 选字翻译）。点击穿透、不抢焦点。
// showNotice({ text, display, ms, icon, onShow }) —— display 不给就用鼠标所在那块屏；同一时间只留一个。
// icon: 'ok'（绿勾，默认）/ 'off'（灰叉，用于关掉某个开关型工具）；onShow(win) 在窗口上屏后调用。

const path = require('path')
const { BrowserWindow, screen } = require('electron')
const { excludeFromCapture } = require('./win32')

const W = 360, H = 76
let cur = null // { win, timer }

function showNotice({ text = '已复制到剪贴板', display, ms = 3200, icon = 'ok', onShow } = {}) {
  display = display || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  if (cur) { clearTimeout(cur.timer); if (!cur.win.isDestroyed()) cur.win.destroy(); cur = null }
  const b = display.bounds
  const bounds = { x: Math.round(b.x + (b.width - W) / 2), y: b.y + 10, width: W, height: H }
  const win = new BrowserWindow({
    ...bounds, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false, focusable: false,
    webPreferences: { contextIsolation: true },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true)
  const me = { win, timer: null }
  cur = me
  win.loadFile(path.join(__dirname, 'notice.html'), { query: { text, icon } })
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return
    win.showInactive(); win.setBounds(bounds)
    excludeFromCapture(win)   // 截图别把提示胶囊拍进去
    if (onShow) try { onShow(win) } catch {}
    // 窗口真正上屏后再开始进场动画，否则动画在隐藏期间就播完了，看起来是"一下子出来"
    setTimeout(() => { if (!win.isDestroyed()) win.webContents.executeJavaScript("document.body.classList.add('in')").catch(() => {}) }, 40)
    me.timer = setTimeout(() => {
      if (win.isDestroyed()) return
      win.webContents.executeJavaScript("document.body.classList.add('leave')").catch(() => {})
      me.timer = setTimeout(() => {
        if (!win.isDestroyed()) win.destroy()
        if (cur === me) cur = null
      }, 560)
    }, ms)
  })
}

module.exports = { showNotice }
