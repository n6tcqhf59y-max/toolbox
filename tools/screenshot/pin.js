// 钉图：截下来的图变成一个始终置顶的小窗口。
// 拖动由主进程轮询光标驱动（渲染进程报 screenX 在窗口跟着动时会抖）；
// 滚轮以光标为中心缩放；双击 / Esc 关；右键菜单 复制 / 另存为 / 翻译 / 关闭。
// 翻译：识别图里的英文、按段落翻成中文，原位盖在图上（见 translate.js）；右上角小按钮在 译 / 原 之间切换。
// 选字：显示出来后后台用 PaddleOCR 识别全图文字（recognizeText），页面上按在字上拖 = 划选、松手自动复制；
//   按在空白处拖 / 按住 Ctrl 拖 = 移动钉图。右键菜单多一项"复制全部文字"。
// 窗口四周留 PAD 透明边给 CSS 投影，图片本体和框选时的选区像素级重合。

const path = require('path')
const fs = require('fs')
const { app, BrowserWindow, ipcMain, screen, clipboard, Menu, dialog } = require('electron')
const { showNotice } = require('../_lib/notice')
const { translateImage } = require('./translate')
const { excludeFromCapture } = require('../_lib/win32')
const pp = require('../_lib/ppocr')
const regions = require('../select-translate/regions')
const winOcr = require('../select-translate/ocr')

const PAD = 24
const pins = new Map() // webContents.id -> { win, image, baseW, baseH, scale, drag, tr, text }
// text：null 还没识别 | { lines, blocks, all } 识别好了（all = 全部文字，按区域换行）
// tr：null 没翻过 | { busy: true } | { blocks, on } 已翻（on = 正显示译文）| { error }
let wired = false

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function contentBounds(pin) {
  const b = pin.win.getBounds()
  return { x: b.x + PAD, y: b.y + PAD, width: b.width - PAD * 2, height: b.height - PAD * 2 }
}
function setContent(pin, x, y, w, h) {
  pin.win.setBounds({
    x: Math.round(x - PAD), y: Math.round(y - PAD),
    width: Math.round(w + PAD * 2), height: Math.round(h + PAD * 2),
  })
}
// 飞行动画把窗口临时放大到覆盖起点和终点（含回弹余量），由渲染进程用 CSS/rAF 做弹性位移。
function coverRect(a, b) {
  const extra = 96
  const ox = b.x + 0.2 * (b.x - a.x)
  const oy = b.y + 0.2 * (b.y - a.y)
  const bw = b.w * 1.2, bh = b.h * 1.2
  const bx = b.x + (b.w - bw) / 2, by = b.y + (b.h - bh) / 2
  const rects = [a, b, { x: ox, y: oy, w: b.w, h: b.h }, { x: bx, y: by, w: bw, h: bh }]
  let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity
  for (const r of rects) {
    L = Math.min(L, r.x); T = Math.min(T, r.y)
    R = Math.max(R, r.x + r.w); B = Math.max(B, r.y + r.h)
  }
  return {
    x: Math.round(L - PAD - extra),
    y: Math.round(T - PAD - extra),
    width: Math.round(R - L + (PAD + extra) * 2),
    height: Math.round(B - T + (PAD + extra) * 2),
  }
}
function currentContent(pin) {
  return { x: pin.initial.x, y: pin.initial.y, w: pin.baseW * pin.scale, h: pin.baseH * pin.scale }
}
function imageRect(pin) {
  if (pin.cover) {
    const c = currentContent(pin)
    return { x: c.x, y: c.y, width: c.w, height: c.h }
  }
  return contentBounds(pin)
}
// 覆盖窗只扩大、不缩小，避免可见 setBounds 缩窗闪一下。
function ensureWindowCovers(pin, c) {
  const need = {
    x: Math.round(c.x - PAD), y: Math.round(c.y - PAD),
    width: Math.round(c.w + PAD * 2), height: Math.round(c.h + PAD * 2),
  }
  const cur = pin.win.getBounds()
  const L = Math.min(cur.x, need.x), T = Math.min(cur.y, need.y)
  const R = Math.max(cur.x + cur.width, need.x + need.width)
  const B = Math.max(cur.y + cur.height, need.y + need.height)
  if (L !== cur.x || T !== cur.y || R - L !== cur.width || B - T !== cur.height) {
    pin.win.setBounds({ x: L, y: T, width: R - L, height: B - T })
  }
  return pin.win.getBounds()
}
function pushFrame(pin) {
  if (!pin || !pin.win || pin.win.isDestroyed()) return
  const win = pin.win.getBounds()
  const c = currentContent(pin)
  try {
    pin.win.webContents.send('pin-frame', {
      scale: pin.scale,
      win: { x: win.x, y: win.y, width: win.width, height: win.height },
      frame: { x: c.x - win.x, y: c.y - win.y, w: c.w, h: c.h },
    })
  } catch {}
}
function settlePin(pin) {
  if (!pin || !pin.win || pin.win.isDestroyed()) return null
  pin.flying = false
  pin.cover = false
  try { pin.win.setIgnoreMouseEvents(false) } catch {}
  const c = currentContent(pin)
  const target = {
    x: Math.round(c.x - PAD), y: Math.round(c.y - PAD),
    width: Math.round(c.w + PAD * 2), height: Math.round(c.h + PAD * 2),
  }
  const cur = pin.win.getBounds()
  // 已经是目标尺寸就不要再 setBounds，Windows 上一次多余的改 bounds 就会抖一下
  if (cur.x !== target.x || cur.y !== target.y || cur.width !== target.width || cur.height !== target.height) {
    pin.win.setBounds(target)
  }
  return pin.win.getBounds()
}

function revealPin(pin) {
  if (!pin || !pin.win || pin.win.isDestroyed() || pin.revealed) return
  pin.revealed = true
  try { pin.win.setOpacity(1) } catch {}
  if (!pin.win.isVisible()) {
    try { pin.win.showInactive() } catch {}
  }
  try { excludeFromCapture(pin.win) } catch {}
  try { pin.win.focus() } catch {}
  if (pin.onShown) { pin.onShown(); pin.onShown = null }
  if (pin.autoTranslate) { pin.autoTranslate = false; translate(pin) }
  recognizeText(pin)
}

function wire() {
  if (wired) return
  wired = true
  const get = (e) => pins.get(e.sender.id)

  ipcMain.on('pin-ready', (e, info) => {
    const pin = get(e); if (!pin) return
    const to = { x: pin.initial.x, y: pin.initial.y, w: pin.baseW, h: pin.baseH }
    // 只有页面已经把第一帧摆到缩略图时才用覆盖窗飞入；否则直接落到正常钉图尺寸，避免全屏空窗或看不见的图。
    const canFly = !!(pin.popFrom && info && info.fly)
    // 飞入模式：窗口创建时已经是 coverRect，这里绝不能再 setBounds，否则 Windows 在 show 前后会抖/跳。
    if (!canFly) setContent(pin, to.x, to.y, to.w, to.h)
    pin.flying = canFly
    pin.cover = canFly
    const wb = pin.win.getBounds()
    try {
      pin.win.webContents.send('pin-layout', {
        fly: canFly, pop: !!pin.pop, pad: PAD,
        win: { x: wb.x, y: wb.y, width: wb.width, height: wb.height },
        from: canFly ? pin.popFrom : null,
        to,
      })
    } catch {}
  })

  ipcMain.on('pin-layout-ok', (e) => {
    const pin = get(e)
    if (!pin || !pin.win || pin.win.isDestroyed()) return
    const to = { x: pin.initial.x, y: pin.initial.y, w: pin.baseW, h: pin.baseH }
    // 先以 opacity 0 进入合成器，等渲染进程确认缩略图/首帧已画完再把透明度打开，避免 Windows 透明窗第一帧闪白/闪黑或闪出 inset 铺满的覆盖窗。
    setImmediate(() => {
      if (pin.win.isDestroyed()) return
      try { pin.win.setBackgroundColor('#00000000') } catch {}
      try { pin.win.setOpacity(0) } catch {}
      pin.win.showInactive()
      try { excludeFromCapture(pin.win) } catch {}
      const wb = pin.win.getBounds()
      try {
        pin.win.webContents.send('pin-shown', {
          fly: !!pin.cover,
          pop: !!pin.pop,
          pad: PAD,
          win: { x: wb.x, y: wb.y, width: wb.width, height: wb.height },
          from: pin.cover ? pin.popFrom : null,
          to,
        })
      } catch {}
      clearTimeout(pin.revealTimer)
      pin.revealTimer = setTimeout(() => revealPin(pin), 400)
    })
  })

  ipcMain.on('pin-first-frame', (e) => {
    const pin = get(e)
    if (pin) revealPin(pin)
  })

  // 钉图已经叠在缩略图上之后，再把历史里那张原图藏起来，全程只看到一张在放大。
  ipcMain.on('pin-cover-thumb', (e, hide) => {
    const pin = get(e)
    if (!pin || !pin.historyId) return
    if (hide) {
      if (pin.thumbCovered) return
      pin.thumbCovered = true
      setHistoryThumbHidden(pin.historyId, true)
    } else if (pin.thumbCovered) {
      pin.thumbCovered = false
      setHistoryThumbHidden(pin.historyId, false)
    }
  })

  ipcMain.handle('pin-settle', (e) => {
    const pin = get(e)
    return pin ? settlePin(pin) : null
  })

  // 先只把窗口藏起来；等渲染进程确认已不可见后再 pin-settle / setBounds，避免同一拍改 bounds 被看到。
  ipcMain.handle('pin-shrink-begin', (e) => {
    const pin = get(e)
    if (!pin || !pin.win || pin.win.isDestroyed()) return null
    try { pin.win.setOpacity(0) } catch {}
    return true
  })
  ipcMain.on('pin-shrink-end', (e) => {
    const pin = get(e)
    if (!pin || !pin.win || pin.win.isDestroyed()) return
    try { pin.win.setOpacity(1) } catch {}
  })

  ipcMain.on('pin-passthrough', (e, on) => {
    const pin = get(e)
    if (!pin || !pin.win || pin.win.isDestroyed()) return
    if (on) pin.win.setIgnoreMouseEvents(true, { forward: true })
    else pin.win.setIgnoreMouseEvents(false)
  })

  ipcMain.on('pin-copy-text', (e, text) => {
    if (text) clipboard.writeText(String(text))
  })

  ipcMain.on('pin-tr-toggle', (e) => { const pin = get(e); if (pin) translate(pin) })

  ipcMain.on('pin-landed', (e) => {
    const pin = get(e)
    if (!pin) return
    pin.flying = false
  })

  ipcMain.on('pin-drag', (e, on) => {
    const pin = get(e); if (!pin) return
    pin.flying = false
    clearInterval(pin.drag)
    pin.drag = null
    if (!on) return
    const p0 = screen.getCursorScreenPoint()
    // 覆盖窗不要 settle/缩窗：整窗平移，画面本地坐标不变，内容连续可见。
    if (pin.cover) {
      const b0 = pin.win.getBounds()
      const i0 = { x: pin.initial.x, y: pin.initial.y }
      pin.drag = setInterval(() => {
        if (pin.win.isDestroyed()) { clearInterval(pin.drag); return }
        const p = screen.getCursorScreenPoint()
        const dx = p.x - p0.x, dy = p.y - p0.y
        pin.win.setBounds({ x: Math.round(b0.x + dx), y: Math.round(b0.y + dy), width: b0.width, height: b0.height })
        const b = pin.win.getBounds()
        pin.initial.x = i0.x + (b.x - b0.x)
        pin.initial.y = i0.y + (b.y - b0.y)
      }, 8)
      return
    }
    const c0 = contentBounds(pin)
    pin.drag = setInterval(() => {
      if (pin.win.isDestroyed()) { clearInterval(pin.drag); return }
      const p = screen.getCursorScreenPoint()
      setContent(pin, c0.x + p.x - p0.x, c0.y + p.y - p0.y, c0.width, c0.height)
    }, 8)
  })

  ipcMain.on('pin-wheel', (e, { up, ox, oy }) => {
    const pin = get(e); if (!pin) return
    pin.flying = false
    const c = imageRect(pin)
    const next = Math.min(5, Math.max(0.1, pin.scale * (up ? 1.1 : 1 / 1.1)))
    if (next === pin.scale) return
    const b = pin.win.getBounds()
    const cx = b.x + ox, cy = b.y + oy
    const fx = c.width ? (cx - c.x) / c.width : 0.5
    const fy = c.height ? (cy - c.y) / c.height : 0.5
    const w = pin.baseW * next, h = pin.baseH * next
    pin.scale = next
    const nx = cx - fx * w, ny = cy - fy * h
    if (pin.cover) {
      pin.initial = { x: nx, y: ny }
      ensureWindowCovers(pin, { x: nx, y: ny, w, h })
      pushFrame(pin)
    } else {
      setContent(pin, nx, ny, w, h)
    }
    e.sender.send('pin-scale', next)
  })

  ipcMain.on('pin-close', (e) => {
    const pin = get(e); if (pin && !pin.win.isDestroyed()) pin.win.destroy()
  })

  ipcMain.on('pin-menu', (e) => {
    const pin = get(e); if (!pin) return
    const tr = pin.tr
    Menu.buildFromTemplate([
      { label: '复制', click: () => { clipboard.writeImage(pin.image); showNotice({ text: '图片已复制到剪贴板' }) } },
      { label: '另存为…', click: () => saveAs(pin) },
      { label: '复制全部文字', enabled: !!(pin.text && pin.text.all), click: () => {
        clipboard.writeText(pin.text.all)
        showNotice({ text: '文字已复制到剪贴板' })
      } },
      { type: 'separator' },
      tr && tr.blocks && tr.blocks.length
        ? { label: tr.on ? '显示原文' : '显示译文', enabled: true, click: () => translate(pin) }
        : { label: tr && tr.busy ? '正在翻译…' : '翻译成中文', enabled: !(tr && tr.busy), click: () => translate(pin) },
      { label: '复制译文', visible: !!(tr && tr.blocks && tr.blocks.length), click: () => {
        clipboard.writeText(tr.blocks.map((b) => b.zh).join('\n\n'))
        showNotice({ text: '译文已复制到剪贴板' })
      } },
      { type: 'separator' },
      { label: `原始大小（当前 ${Math.round(pin.scale * 100)}%）`, enabled: pin.scale !== 1, click: () => {
        const c = imageRect(pin)
        pin.scale = 1
        if (pin.cover) {
          pin.initial = { x: c.x, y: c.y }
          ensureWindowCovers(pin, { x: c.x, y: c.y, w: pin.baseW, h: pin.baseH })
          pushFrame(pin)
        } else {
          setContent(pin, c.x, c.y, pin.baseW, pin.baseH)
        }
        pin.win.webContents.send('pin-scale', 1)
      } },
      { label: '关闭', click: () => pin.win.webContents.send('pin-closing') },
    ]).popup({ window: pin.win })
  })
}

// 第一次：识别 + 翻译，结果发给页面盖到图上；之后：在译文 / 原文之间切换
async function translate(pin) {
  const send = (ch, d) => { if (!pin.win.isDestroyed()) pin.win.webContents.send(ch, d) }
  const tr = pin.tr
  if (tr && tr.busy) return
  if (tr && tr.blocks && tr.blocks.length) {
    tr.on = !tr.on
    send('pin-tr-show', tr.on)
    return
  }
  pin.tr = { busy: true }
  send('pin-tr-busy')
  try {
    const r = await translateImage(pin.image)
    pin.tr = { blocks: r.blocks, on: r.blocks.length > 0 }
    send('pin-tr', r)
  } catch (e) {
    pin.tr = null // 失败了下次还能再点
    send('pin-tr', { error: e.message })
  }
}

// 识别全图文字，发给页面做划选。和选字翻译同一套：PaddleOCR → regions.build（按区域、字级位置），
// 起不来退回 Windows OCR。小图先放大 2 倍再认（钉图常是一小块界面，十来像素的字放大后准得多）。
async function recognizeText(pin) {
  const send = (d) => { if (!pin.win.isDestroyed()) pin.win.webContents.send('pin-text', d) }
  try {
    const r = await recognizeImageText(pin.image)
    pin.text = { lines: r.lines, all: r.all }
    send(r)
  } catch (e) { send({ error: e.message }) }
}

// image → { W, H, lines, blocks, all }，坐标是图片像素
async function recognizeImageText(image) {
  const { width: W, height: H } = image.getSize()
  const k = W * H < 400000 ? 2 : 1
  const src = k > 1 ? image.resize({ width: W * k, height: H * k, quality: 'best' }) : image
  let out
  try {
    const r = await pp.recognize(src.toBitmap(), W * k, H * k)
    out = regions.build(r.lines, [])
  } catch (e) {
    const r = await winOcr.recognize(src)
    out = { lines: r.lines.map((l, i) => ({ ...l, b: i })), blocks: r.lines.map((l) => ({ box: l.box, full: '' })) }
  }
  const f = (v) => v / k
  const box = (b) => ({ x: f(b.x), y: f(b.y), w: f(b.w), h: f(b.h) })
  const lines = out.lines.map((l) => ({
    b: l.b, box: box(l.box),
    words: l.words.map((w) => ({ s: w.s, ...box(w), cs: w.cs && w.cs.map(([c, x, cw]) => [c, f(x), f(cw)]) })),
  }))
  // 全部文字：同一区域的词按中英文规则拼（两边都不是汉字才补空格），区域之间换行
  const per = new Map()
  for (const l of lines) { if (!per.has(l.b)) per.set(l.b, []); per.get(l.b).push(...l.words) }
  const all = [...per.values()].map((ws) => winOcr.joinWords(ws)).join('\n')
  return { W, H, lines, all, blocks: out.blocks.map((b) => ({ box: box(b.box) })) }
}

async function saveAs(pin) {
  const dir = path.join(app.getPath('pictures'), '工具箱')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const r = await dialog.showSaveDialog(pin.win, {
    defaultPath: path.join(dir, `截图_${stamp()}.png`),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }, { name: 'JPEG 图片', extensions: ['jpg'] }],
  })
  if (r.canceled || !r.filePath) return
  const buf = /\.jpe?g$/i.test(r.filePath) ? pin.image.toJPEG(95) : pin.image.toPNG()
  fs.writeFileSync(r.filePath, buf)
}

function setHistoryThumbHidden(id, hide) {
  if (!id) return
  try { require('./history').setThumbHidden(id, hide) } catch {}
}

function actualWinBounds(win, fallback) {
  try {
    const b = win.getBounds()
    if (b && b.width > 0 && b.height > 0) return { x: b.x, y: b.y, width: b.width, height: b.height }
  } catch {}
  return { x: fallback.x, y: fallback.y, width: fallback.width, height: fallback.height }
}

// rect：DIP，相对 display 左上角；image：已裁好的 nativeImage。
// 返回的 promise 在钉图窗口真正显示出来之后 resolve（调用方这时再关框选层，无缝衔接）。
// pop：弹出入场（历史点开会飞，截图钉上是原地弹性弹出）。
// from：历史缩略图的屏幕 DIP 矩形；窗口先覆盖起点和终点，由页面用 transform 从原处放大并移到屏幕中间。
// translate：显示出来后立刻开始翻译（截图框选时点的"翻译"）。
function openPin({ display, rect, image, pop = false, translate = false, from = null }) {
  wire()
  return new Promise((resolve) => {
    const x = display.bounds.x + rect.x, y = display.bounds.y + rect.y
    const popFrom = (pop && from && from.w > 8 && from.h > 8)
      ? { x: from.x, y: from.y, w: from.w, h: from.h, id: from.id || null, radius: from.radius || 10, fit: from.fit || 'fill' }
      : null
    const dest = { x, y, w: rect.width, h: rect.height }
    const start = popFrom
      ? coverRect(popFrom, dest)
      : { x: Math.round(x - PAD), y: Math.round(y - PAD), width: Math.round(rect.width + PAD * 2), height: Math.round(rect.height + PAD * 2) }
    const win = new BrowserWindow({
      x: start.x, y: start.y,
      width: start.width, height: start.height,
      show: false, opacity: 0, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false,
      enableLargerThanScreen: true,
      webPreferences: { preload: path.join(__dirname, 'pin-preload.js'), contextIsolation: true, backgroundThrottling: false },
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    const pin = {
      win, image, baseW: rect.width, baseH: rect.height, scale: 1, drag: null,
      initial: { x, y }, onShown: resolve, tr: null, autoTranslate: translate, text: null,
      popFrom, pop: !!pop, flying: !!popFrom, cover: !!popFrom, revealed: false, revealTimer: null,
      historyId: (from && from.id) || null, thumbCovered: false,
    }
    const id = win.webContents.id
    pins.set(id, pin)
    win.on('closed', () => {
      clearTimeout(pin.revealTimer); clearInterval(pin.drag); pins.delete(id)
      if (pin.thumbCovered && pin.historyId) {
        pin.thumbCovered = false
        setHistoryThumbHidden(pin.historyId, false)
      }
      if (pin.onShown) pin.onShown()
    })
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('pin-init', {
        src: image.toDataURL(), pad: PAD, pop, from: !!popFrom, baseW: rect.width, baseH: rect.height,
        // 飞入几何随 init 一起发，页面在 ready/show 之前就能摆到缩略图，避免覆盖窗被 inset 铺满成全屏。
        // 用创建后的实际 bounds（可能被系统微调），这样起点能对准缩略图的屏幕矩形。
        fly: popFrom ? { win: actualWinBounds(win, start), from: popFrom, to: dest } : null,
      })
    })
    win.loadFile(path.join(__dirname, 'pin.html'))
    setTimeout(() => {
      if (pin.win && !pin.win.isDestroyed()) revealPin(pin)
      else if (pin.onShown) { pin.onShown(); pin.onShown = null }
    }, 3000) // 兜底：别让框选层卡住
  })
}

function closeAllPins() {
  for (const pin of pins.values()) if (!pin.win.isDestroyed()) pin.win.destroy()
}

module.exports = { openPin, closeAllPins, recognizeImageText }
