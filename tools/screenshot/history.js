// 钉图历史：每次钉图把图存一份到 userData/pin-history/，最多留最近 50 张。
// 历史窗口（history.html）按时间倒序列出缩略图 + 钉图时间，点一张 = 重新钉到鼠标所在屏中央。
//
// record(image, rect)  rect 是钉图时的 DIP 尺寸 { width, height }
// openHistory({ onOpen(entry, image) })

const path = require('path')
const fs = require('fs')
const { app, BrowserWindow, ipcMain, nativeImage, screen } = require('electron')

const MAX = 50
const dir = () => path.join(app.getPath('userData'), 'pin-history')
const indexFile = () => path.join(dir(), 'index.json')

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

let win = null
let onOpen = null
let wired = false
function wire() {
  if (wired) return
  wired = true
  ipcMain.handle('ph-list', () => listForPage())
  ipcMain.on('ph-open', (_e, id) => {
    const entry = load().find((x) => x.id === id)
    if (!entry || !onOpen) return
    const image = nativeImage.createFromPath(path.join(dir(), id + '.png'))
    if (!image.isEmpty()) onOpen(entry, image)
  })
  ipcMain.on('ph-close', () => { if (win && !win.isDestroyed()) win.close() })
}

function openHistory(opts = {}) {
  wire()
  onOpen = opts.onOpen || null
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return }
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const W = Math.min(1080, wa.width - 80), H = Math.min(760, wa.height - 80)
  win = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 2), width: W, height: H,
    minWidth: 520, minHeight: 360,
    show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    title: '截图历史',
    webPreferences: { preload: path.join(__dirname, 'history-preload.js'), contextIsolation: true },
  })
  win.loadFile(path.join(__dirname, 'history.html'))
  win.once('ready-to-show', () => { win.show(); win.focus() })
  win.on('closed', () => { win = null })
}

module.exports = { record, openHistory }
