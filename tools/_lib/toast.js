// 屏幕右下角的玻璃小提示。点一下执行 onClick（比如打开所在文件夹）。
// showToast({ display, title, body, onClick, ms, actions }) → { update({title, body, ms, actions}), close() }
//   actions = [{ id, label, onClick }]：提示下方一排小按钮（点了执行并关掉提示）；有按钮时提示框加高。

const path = require('path')
const { BrowserWindow, ipcMain } = require('electron')

const W = 340, H = 86, HA = 120
const toasts = new Map() // webContents.id -> { onClick, actions, close }
let wired = false
function wire() {
  if (wired) return
  wired = true
  ipcMain.on('toast-click', (e) => { const t = toasts.get(e.sender.id); if (t) { t.onClick && t.onClick(); t.close() } })
  ipcMain.on('toast-close', (e) => { const t = toasts.get(e.sender.id); if (t) t.close() })
  ipcMain.on('toast-action', (e, id) => {
    const t = toasts.get(e.sender.id)
    const a = t && (t.actions || []).find((x) => x.id === id)
    if (a) { t.close(); a.onClick && a.onClick() }
  })
}

function showToast({ display, title, body = '', onClick = null, ms = 5000, actions = null }) {
  wire()
  const wa = display.workArea
  const h = actions && actions.length ? HA : H
  const bounds = { x: wa.x + wa.width - W - 16, y: wa.y + wa.height - h - 16, width: W, height: h }
  const win = new BrowserWindow({
    ...bounds, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, 'toast-preload.js'), contextIsolation: true },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  let timer = null
  const id = win.webContents.id
  const close = () => {
    clearTimeout(timer)
    toasts.delete(id)
    if (!win.isDestroyed()) win.webContents.send('toast-leave')
    setTimeout(() => { if (!win.isDestroyed()) win.destroy() }, 220)
  }
  const arm = (t) => { clearTimeout(timer); if (t > 0) timer = setTimeout(close, t) }
  toasts.set(id, { onClick, actions, close })
  win.loadFile(path.join(__dirname, 'toast.html'))
  win.webContents.once('did-finish-load', () => {
    win.webContents.send('toast-set', { title, body, clickable: !!onClick, actions: (actions || []).map((a) => ({ id: a.id, label: a.label })) })
    win.showInactive(); win.setBounds(bounds)
    arm(ms)
  })
  return {
    update(p) {
      if (win.isDestroyed()) return
      if ('onClick' in p) toasts.get(id) && (toasts.get(id).onClick = p.onClick)
      win.webContents.send('toast-set', { title: p.title, body: p.body || '', clickable: !!(toasts.get(id) || {}).onClick })
      arm(p.ms ?? 5000)
    },
    close,
  }
}

module.exports = { showToast }
