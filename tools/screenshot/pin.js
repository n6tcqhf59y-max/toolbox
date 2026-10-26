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

function wire() {
  if (wired) return
  wired = true
  const get = (e) => pins.get(e.sender.id)

  ipcMain.on('pin-ready', (e) => {
    const pin = get(e); if (!pin) return
    pin.win.showInactive()
    setContent(pin, pin.initial.x, pin.initial.y, pin.baseW, pin.baseH) // 副屏缩放比不同，show 后再校一次
    pin.win.focus()
    if (pin.onShown) { pin.onShown(); pin.onShown = null }
    if (pin.autoTranslate) { pin.autoTranslate = false; translate(pin) }
    recognizeText(pin)
  })

  ipcMain.on('pin-copy-text', (e, text) => {
    if (text) clipboard.writeText(String(text))
  })

  ipcMain.on('pin-tr-toggle', (e) => { const pin = get(e); if (pin) translate(pin) })

  ipcMain.on('pin-drag', (e, on) => {
    const pin = get(e); if (!pin) return
    clearInterval(pin.drag)
    pin.drag = null
    if (!on) return
    const c0 = contentBounds(pin), p0 = screen.getCursorScreenPoint()
    pin.drag = setInterval(() => {
      if (pin.win.isDestroyed()) { clearInterval(pin.drag); return }
      const p = screen.getCursorScreenPoint()
      setContent(pin, c0.x + p.x - p0.x, c0.y + p.y - p0.y, c0.width, c0.height)
    }, 8)
  })

  ipcMain.on('pin-wheel', (e, { up, ox, oy }) => {
    const pin = get(e); if (!pin) return
    const c = contentBounds(pin)
    const next = Math.min(5, Math.max(0.1, pin.scale * (up ? 1.1 : 1 / 1.1)))
    if (next === pin.scale) return
    pin.scale = next
    const w = pin.baseW * next, h = pin.baseH * next
    // 光标下那个点缩放前后不动
    const fx = (ox - PAD) / c.width, fy = (oy - PAD) / c.height
    const cx = c.x + (ox - PAD), cy = c.y + (oy - PAD)
    setContent(pin, cx - fx * w, cy - fy * h, w, h)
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
      tr && tr.blocks
        ? { label: tr.on ? '显示原文' : '显示译文', enabled: tr.blocks.length > 0, click: () => translate(pin) }
        : { label: tr && tr.busy ? '正在翻译…' : '翻译成中文', enabled: !(tr && tr.busy), click: () => translate(pin) },
      { label: '复制译文', visible: !!(tr && tr.blocks && tr.blocks.length), click: () => {
        clipboard.writeText(tr.blocks.map((b) => b.zh).join('\n\n'))
        showNotice({ text: '译文已复制到剪贴板' })
      } },
      { type: 'separator' },
      { label: `原始大小（当前 ${Math.round(pin.scale * 100)}%）`, enabled: pin.scale !== 1, click: () => {
        const c = contentBounds(pin)
        pin.scale = 1
        setContent(pin, c.x, c.y, pin.baseW, pin.baseH)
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
  if (tr && tr.blocks) {
    if (!tr.blocks.length) return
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

// rect：DIP，相对 display 左上角；image：已裁好的 nativeImage。
// 返回的 promise 在钉图窗口真正显示出来之后 resolve（调用方这时再关框选层，无缝衔接）。
// pop：从历史里重新打开时给一个弹出动画（截图时是从选区"浮起来"，不需要）。
// translate：显示出来后立刻开始翻译（截图框选时点的"翻译"）。
function openPin({ display, rect, image, pop = false, translate = false }) {
  wire()
  return new Promise((resolve) => {
    const x = display.bounds.x + rect.x, y = display.bounds.y + rect.y
    const win = new BrowserWindow({
      x: Math.round(x - PAD), y: Math.round(y - PAD),
      width: Math.round(rect.width + PAD * 2), height: Math.round(rect.height + PAD * 2),
      show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false,
      webPreferences: { preload: path.join(__dirname, 'pin-preload.js'), contextIsolation: true },
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    const pin = {
      win, image, baseW: rect.width, baseH: rect.height, scale: 1, drag: null,
      initial: { x, y }, onShown: resolve, tr: null, autoTranslate: translate, text: null,
    }
    const id = win.webContents.id
    pins.set(id, pin)
    win.on('closed', () => { clearInterval(pin.drag); pins.delete(id); if (pin.onShown) pin.onShown() })
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('pin-init', { src: image.toDataURL(), pad: PAD, pop, baseW: rect.width, baseH: rect.height })
    })
    win.loadFile(path.join(__dirname, 'pin.html'))
    setTimeout(() => { if (pin.onShown) { pin.onShown(); pin.onShown = null } }, 3000) // 兜底：别让框选层卡住
  })
}

function closeAllPins() {
  for (const pin of pins.values()) if (!pin.win.isDestroyed()) pin.win.destroy()
}

module.exports = { openPin, closeAllPins, recognizeImageText }
