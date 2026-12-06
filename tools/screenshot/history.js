// 钉图历史：每次钉图把图存一份到 userData/pin-history/，最多留最近 50 张。
// 历史窗口按原比例一张张挤进空隙（不按整齐行列、不显示时间尺寸），背景用主窗口同一套壁纸玻璃。
// 窗口可拖边缘改大小，尺寸记在 pin-history/window.json；横线按钮把窗口最小化到任务栏。
// 点一张 = 重新钉到鼠标所在屏中央。
//
// record(image, rect)  rect 是钉图时的 DIP 尺寸 { width, height }
// openHistory({ onOpen(entry, image) })

const path = require('path')
const fs = require('fs')
const { app, BrowserWindow, ipcMain, nativeImage, screen } = require('electron')
const wallpaperBg = require('../../wallpaper-bg')
const { excludeFromCapture } = require('../_lib/win32')

// 无边框透明 + thickFrame:false 时，Windows 上 win.minimize() 经常是空操作，用 ShowWindow 兜底。
const SW_MINIMIZE = 6
let showWindowFn = null
try {
  const koffi = require('koffi')
  showWindowFn = koffi.load('user32.dll').func('bool __stdcall ShowWindow(uint64_t hWnd, int nCmdShow)')
} catch {}
function minimizeWin() {
  if (!win || win.isDestroyed()) return
  try { win.setIgnoreMouseEvents(false) } catch {}
  try { win.setSkipTaskbar(false) } catch {}
  try { win.setMinimizable(true) } catch {}
  try { win.minimize() } catch {}
  if (win.isDestroyed() || win.isMinimized()) return
  if (!showWindowFn) return
  try {
    const hwnd = win.getNativeWindowHandle().readBigUInt64LE(0)
    showWindowFn(hwnd, SW_MINIMIZE)
  } catch {}
}

const MAX = 50
const PAD = 24
const MIN_W = 640
const MIN_H = 420
const dir = () => path.join(app.getPath('userData'), 'pin-history')
const indexFile = () => path.join(dir(), 'index.json')
const boundsFile = () => path.join(dir(), 'window.json')

function load() {
  try { return JSON.parse(fs.readFileSync(indexFile(), 'utf8')) } catch { return [] }
}
function save(list) {
  fs.mkdirSync(dir(), { recursive: true })
  fs.writeFileSync(indexFile(), JSON.stringify(list, null, 1))
}

function record(image, rect) {
  try {
    fs.mkdirSync(dir(), { recursive: true })
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    fs.writeFileSync(path.join(dir(), id + '.png'), image.toPNG())
    const list = load()
    list.unshift({ id, time: Date.now(), width: Math.round(rect.width), height: Math.round(rect.height) })
    for (const old of list.splice(MAX)) {
      try { fs.unlinkSync(path.join(dir(), old.id + '.png')) } catch {}
    }
    save(list)
    if (win && !win.isDestroyed()) win.webContents.send('ph-list', listForPage())
  } catch {}
}

function listForPage() {
  return load()
    .filter((e) => fs.existsSync(path.join(dir(), e.id + '.png')))
    .map((e) => ({ ...e, src: 'file:///' + path.join(dir(), e.id + '.png').replace(/\\/g, '/') }))
}

function loadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'))
    if (!b || typeof b.width !== 'number' || typeof b.height !== 'number') return null
    return b
  } catch { return null }
}
function writeBounds(data) {
  try {
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(boundsFile(), JSON.stringify(data))
  } catch {}
}

function clampBounds(b, wa) {
  const width = Math.max(MIN_W, Math.min(Math.round(b.width), wa.width))
  const height = Math.max(MIN_H, Math.min(Math.round(b.height), wa.height))
  let x = Math.round(b.x), y = Math.round(b.y)
  const visible =
    x + width > wa.x + 40 && x < wa.x + wa.width - 40 &&
    y + height > wa.y + 40 && y < wa.y + wa.height - 40
  if (!visible) {
    x = Math.round(wa.x + (wa.width - width) / 2)
    y = Math.round(wa.y + (wa.height - height) / 2)
  } else {
    x = Math.min(Math.max(x, wa.x), wa.x + wa.width - width)
    y = Math.min(Math.max(y, wa.y), wa.y + wa.height - height)
  }
  return { x, y, width, height }
}

function defaultBounds(wa) {
  const width = Math.max(MIN_W, Math.min(Math.max(800, wa.width - 40), wa.width))
  const height = Math.max(MIN_H, Math.min(Math.max(560, wa.height - 40), wa.height))
  return {
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: Math.round(wa.y + (wa.height - height) / 2),
    width, height,
  }
}

let win = null
let onOpen = null
let wired = false
let boundsSaveTimer = null

function persistNow() {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  const b = win.getBounds()
  writeBounds({ x: b.x, y: b.y, width: b.width, height: b.height })
}
function persistSoon() {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  clearTimeout(boundsSaveTimer)
  boundsSaveTimer = setTimeout(() => {
    if (!win || win.isDestroyed() || win.isMinimized()) return
    persistNow()
  }, 400)
}

function wire() {
  if (wired) return
  wired = true
  ipcMain.handle('ph-list', () => listForPage())
  ipcMain.on('ph-open', (_e, id, origin) => {
    const entry = load().find((x) => x.id === id)
    if (!entry || !onOpen) return
    const image = nativeImage.createFromPath(path.join(dir(), id + '.png'))
    if (image.isEmpty()) return
    let from = null
    if (origin && typeof origin.x === 'number' && win && !win.isDestroyed()) {
      let ox, oy, ow = origin.w, oh = origin.h
      // 优先用渲染进程的 window.screenX/Y + getBoundingClientRect，避免 getBounds 含标题栏/边框或与客户区不一致。
      if (typeof origin.screenX === 'number' && typeof origin.screenY === 'number') {
        ox = origin.screenX + origin.x
        oy = origin.screenY + origin.y
      } else {
        const b = (win.getContentBounds && win.getContentBounds()) || win.getBounds()
        let z = 1
        try { z = win.webContents.getZoomFactor() || 1 } catch {}
        ox = b.x + origin.x * z
        oy = b.y + origin.y * z
        ow = origin.w * z
        oh = origin.h * z
      }
      from = { x: ox, y: oy, w: ow, h: oh, id: entry.id, radius: origin.radius || 10, fit: origin.fit || 'fill' }
    }
    onOpen(entry, image, from)
  })
  ipcMain.on('ph-close', () => { if (win && !win.isDestroyed()) win.close() })
}

// 打开放大时把对应缩略图藏起来（占位保留，不重排），钉图关掉后再显示。按 id 计数，避免同一张开了两枚钉图时提前恢复。
const hiddenThumbs = new Map()
function setThumbHidden(id, hide) {
  if (!id) return
  const n = hiddenThumbs.get(id) || 0
  const next = hide ? n + 1 : Math.max(0, n - 1)
  if (next) hiddenThumbs.set(id, next)
  else hiddenThumbs.delete(id)
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('ph-thumb', { id, hide: next > 0 }) } catch {}
  }
}
function syncHiddenThumbs() {
  if (!win || win.isDestroyed()) return
  try {
    for (const [id, n] of hiddenThumbs) win.webContents.send('ph-thumb', { id, hide: n > 0 })
  } catch {}
}

function openHistory(opts = {}) {
  wire()
  onOpen = opts.onOpen || null
  if (win && !win.isDestroyed()) { win.show(); win.focus(); excludeFromCapture(win); return }

  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const saved = loadBounds()
  const start = saved ? clampBounds(saved, wa) : defaultBounds(wa)

  win = new BrowserWindow({
    x: start.x, y: start.y, width: start.width, height: start.height,
    minWidth: MIN_W, minHeight: MIN_H,
    show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: true, maximizable: false, fullscreenable: false,
    hasShadow: false, thickFrame: false, skipTaskbar: false,
    title: '截图历史', icon: path.join(__dirname, '..', '..', 'appicon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'history-preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  })
  const wcId = win.webContents.id
  try { win.setMinimizable(true) } catch {}
  try { win.setSkipTaskbar(false) } catch {}
  win.loadFile(path.join(__dirname, 'history.html'))

  let bgKey = '', lastGeo = '', loaded = false
  function pushBg() {
    if (win.isDestroyed()) return
    try {
      const v = wallpaperBg.getVirtual()
      if (v.key === bgKey) return
      bgKey = v.key
      win.webContents.send('ph-bg', { dataURL: v.dataURL })
    } catch (e) { console.error('截图历史壁纸贴图失败：' + e.message) }
  }
  function pushGeo() {
    if (win.isDestroyed()) return
    const v = wallpaperBg.winPosInVirtual(win, win.getBounds())
    const g = { winPos: v.winPos, screenSize: v.size }
    const k = JSON.stringify(g)
    if (k === lastGeo) return
    lastGeo = k
    win.webContents.send('ph-geo', g)
  }
  win.on('move', () => { pushGeo(); persistSoon() })
  win.on('resize', () => { pushGeo(); persistSoon() })
  const onDisplay = () => { bgKey = ''; pushBg(); lastGeo = ''; pushGeo() }
  screen.on('display-metrics-changed', onDisplay)
  screen.on('display-added', onDisplay)
  screen.on('display-removed', onDisplay)
  const bgTimer = setInterval(() => { if (!win.isDestroyed() && win.isVisible()) pushBg() }, 5000)

  function reveal() {
    if (win.isDestroyed() || !loaded) return
    win.show(); win.focus()
    excludeFromCapture(win)
    pushGeo()
    win.webContents.send('ph-reveal')
  }
  win.webContents.on('did-finish-load', () => {
    loaded = true
    bgKey = ''; lastGeo = ''
    pushBg(); pushGeo()
    reveal()
    syncHiddenThumbs()
  })

  let dragTimer = null
  function stopFollow() {
    clearInterval(dragTimer); dragTimer = null
  }
  function drag(on) {
    stopFollow()
    if (win.isDestroyed()) return
    if (!on) return
    const c0 = screen.getCursorScreenPoint(), b0 = win.getBounds()
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return stopFollow()
      const c = screen.getCursorScreenPoint()
      win.setBounds({ x: b0.x + c.x - c0.x, y: b0.y + c.y - c0.y, width: b0.width, height: b0.height })
    }, 8)
  }
  function resize(on, edge) {
    stopFollow()
    if (win.isDestroyed()) return
    if (!on || !edge) return
    const c0 = screen.getCursorScreenPoint(), b0 = win.getBounds()
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return stopFollow()
      const c = screen.getCursorScreenPoint()
      const dx = c.x - c0.x, dy = c.y - c0.y
      let { x, y, width, height } = b0
      if (edge.includes('e')) width = b0.width + dx
      if (edge.includes('s')) height = b0.height + dy
      if (edge.includes('w')) width = b0.width - dx
      if (edge.includes('n')) height = b0.height - dy
      width = Math.max(MIN_W, width)
      height = Math.max(MIN_H, height)
      if (edge.includes('w')) x = b0.x + b0.width - width
      if (edge.includes('n')) y = b0.y + b0.height - height
      win.setBounds({ x, y, width, height })
    }, 8)
  }
  const onAction = (e, a) => {
    if (e.sender.id !== wcId) return
    switch (a.type) {
      case 'drag': drag(!!a.value); break
      case 'resize': resize(!!a.value, a.edge); break
      case 'min':
        minimizeWin()
        break
      case 'passthrough':
        if (win.isDestroyed()) break
        if (a.value) win.setIgnoreMouseEvents(true, { forward: true })
        else win.setIgnoreMouseEvents(false)
        break
    }
  }
  ipcMain.on('ph-action', onAction)

  win.on('close', () => { persistNow() })
  win.on('closed', () => {
    clearTimeout(boundsSaveTimer)
    clearInterval(bgTimer); stopFollow()
    ipcMain.removeListener('ph-action', onAction)
    screen.removeListener('display-metrics-changed', onDisplay)
    screen.removeListener('display-added', onDisplay)
    screen.removeListener('display-removed', onDisplay)
    win = null
  })
}

module.exports = { record, openHistory, setThumbHidden }
