// 选字翻译：按快捷键 → 鼠标所在那块屏右侧中间拉出一块玻璃输入台（中文→英文，其它→中文），屏幕其余地方照常用（鼠标穿透）。
// 输入台标题栏的「划选屏幕」开关打开（2026-10 用户要求，以前一按快捷键就整屏定住）→ 这块屏"定住"并识别所有文字
//   （PaddleOCR，按区域整理，见 regions.js），定住的画面上像网页一样拖鼠标划选，划中就翻，译文在选区旁边弹一块玻璃气泡。
// 只有一个窗口：freeze 铺满该屏、透明、可聚焦（输入台要打字）。只开输入台时输入台以外 setIgnoreMouseEvents 穿透；
//   划选时不穿透、底下铺定住的截图。玻璃是页面里 WebGL 拿截图做折射画的。窗口排除出截屏，开划选时重新截屏才不会拍到输入台。
// 划选中 Esc / 右键 = 关掉划选回到只有输入台；只有输入台时 Esc / ✕ / 再按一次快捷键 退出。

const path = require('path')
const { BrowserWindow, ipcMain, globalShortcut, clipboard, screen } = require('electron')
const { grabDisplay } = require('../_lib/grab')
const { desktopIconLabels, topLevelWindowRects, excludeFromCapture } = require('../_lib/win32')
const pp = require('../_lib/ppocr')
const regions = require('./regions')
const { synthesize, VOICES } = require('../_lib/edge-tts')
const { Translator } = require('../screen-translate/translator')
const ocr = require('./ocr')

let ctx = null
let freeze = null          // { win, display, k, done, selecting, seq }
let toZh = null, toEn = null
let busy = false
let wired = false

function translators() {
  if (!toZh) {
    toZh = new Translator({ cacheFile: path.join(ctx.userData, 'select-translate-zh.json'), log: ctx.log, to: 'zh-Hans' })
    toEn = new Translator({ cacheFile: path.join(ctx.userData, 'select-translate-en.json'), log: ctx.log, to: 'en' })
  }
  return { toZh, toEn }
}

function wire() {
  if (wired) return
  wired = true

  ipcMain.on('st-freeze-exit', () => closeFreeze())
  ipcMain.on('st-copy', (_e, text) => { if (text) clipboard.writeText(String(text)) })
  ipcMain.on('st-freeze-painted', (e) => {
    if (!freeze || e.sender !== freeze.win.webContents) return
    const f = freeze, w = f.win
    if (f.revealed) return
    f.revealed = true
    // 窗口一创建就以 opacity 0 显示着（见 run），页面在"可见"状态下画好截图才发 painted，这里再约 120ms 推到不透明。
    // 以前是隐藏着画、画完 show()：隐藏窗口的帧不一定送上屏，show 出来第一帧是空白底，整屏闪一下白。
    let i = 0
    const ramp = setInterval(() => {
      if (w.isDestroyed()) return clearInterval(ramp)
      i++
      w.setOpacity(Math.min(1, i / 7))
      if (i < 7) return
      clearInterval(ramp)
      w.focus()
      w.webContents.send('st-revealed')
    }, 16)
  })

  // 只有输入台时：鼠标不在玻璃上就穿透到底下的程序（页面 mousemove 报）
  ipcMain.on('st-passthrough', (e, on) => {
    if (!freeze || e.sender !== freeze.win.webContents || freeze.selecting) return
    freeze.win.setIgnoreMouseEvents(!!on, { forward: true })
  })
  ipcMain.on('st-select', (e, on) => {
    if (!freeze || e.sender !== freeze.win.webContents) return
    if (on) startSelect(freeze); else stopSelect(freeze)
  })

  ipcMain.handle('st-translate', async (_e, { text, to }) => {
    const { toZh, toEn } = translators()
    return (to === 'en' ? toEn : toZh).translate(text)
  })
  ipcMain.handle('st-speak', async (_e, { text, lang }) => {
    const voice = lang === 'zh' ? VOICES.zh : VOICES.en
    const mp3 = await synthesize(text.slice(0, 1500), voice)
    return mp3
  })
}

// ---------- 识别 ----------

// 这块屏上没被窗口挡住的桌面图标名框，换成相对该屏左上角的物理像素。
// 必须在定住窗口创建之前取（不然最上面的窗口永远是它自己，整屏都算被挡住）
function visibleIcons(display) {
  try {
    const o = screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y })
    const sf = display.scaleFactor
    const W = display.bounds.width * sf, H = display.bounds.height * sf
    const wins = topLevelWindowRects()
    const cover = (r) => wins.some((w) => {
      const ow = Math.min(r.x + r.width, w.x + w.width) - Math.max(r.x, w.x)
      const oh = Math.min(r.y + r.height, w.y + w.height) - Math.max(r.y, w.y)
      return ow > 0 && oh > 0 && ow * oh > r.width * r.height * 0.3
    })
    return desktopIconLabels()
      .filter((r) => !cover(r))
      .map((r) => ({ ...r, x: r.x - o.x, y: r.y - o.y }))
      .filter((r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= W && r.y + r.height <= H)
  } catch (e) {
    ctx.log('读桌面图标失败: ' + e.message)
    return []
  }
}

// PaddleOCR + 按区域整理；PaddleOCR 起不来（模型/运行库坏了）退回 Windows 自带 OCR，一行一个区域
async function recognize(image, icons) {
  const { width: W, height: H } = image.getSize()
  try {
    const r = await pp.recognize(image.toBitmap(), W, H)
    const out = regions.build(r.lines, icons)
    return { ms: r.ms, engine: 'paddle', ...out }
  } catch (e) {
    ctx.log('PaddleOCR 失败，退回 Windows OCR: ' + (e.stack || e.message))
    const r = await ocr.recognize(image)
    return {
      ms: r.ms, engine: 'windows',
      lines: r.lines.map((l, i) => ({ ...l, b: i })),
      blocks: r.lines.map((l) => ({ box: l.box, full: '' })),
    }
  }
}

// ---------- 划选：定住这块屏 + 识别 ----------

async function startSelect(f) {
  if (f.selecting) return
  f.selecting = true
  const my = ++f.seq
  const win = f.win
  try {
    // 桌面图标被窗口挡住与否要排除掉自己这个铺满的窗口：先设成穿透（带 WS_EX_TRANSPARENT，topLevelWindowRects 会跳过它）
    win.setIgnoreMouseEvents(true, { forward: true })
    const icons = visibleIcons(f.display)
    excludeFromCapture(win)   // 截屏拍不到输入台 / 气泡
    const { image } = await grabDisplay(f.display)
    if (freeze !== f || f.seq !== my || win.isDestroyed()) return
    win.setIgnoreMouseEvents(false)
    win.focus()
    const size = image.getSize()
    f.k = size.width / f.display.bounds.width
    win.webContents.send('st-bg', { w: size.width, h: size.height, bgra: image.toBitmap() })
    // 拿不到焦点时页面收不到 Esc，退回全局注册（拿到焦点就别注册：输入法里按 Esc 取消候选会被它吃掉）
    setTimeout(() => {
      if (freeze !== f || f.seq !== my || win.isDestroyed() || win.isFocused() || f.escGlobal) return
      ctx.log('定住窗口没拿到焦点，Esc 改全局注册')
      try { globalShortcut.register('Escape', () => { if (!win.isDestroyed()) win.webContents.send('st-esc') }); f.escGlobal = true } catch {}
    }, 300)

    const r = await recognize(image, icons)
    if (freeze !== f || f.seq !== my || win.isDestroyed()) return
    const k = f.k
    const s = (v) => Math.round(v / k * 10) / 10
    const box = (x) => ({ x: s(x.x), y: s(x.y), w: s(x.w), h: s(x.h) })
    const lines = r.lines.map((l) => ({
      lang: l.lang, b: l.b, box: box(l.box),
      words: l.words.map((w) => ({ s: w.s, ...box(w), cs: w.cs && w.cs.map(([c, x, cw]) => [c, s(x), s(cw)]) })),
    }))
    const blocks = r.blocks.map((x) => ({ full: x.full, box: box(x.box) }))
    ctx.log(`识别(${r.engine}) ${blocks.length} 个区域 ${lines.length} 行，用时 ${r.ms}ms，桌面图标 ${icons.length} 个`)
    win.webContents.send('st-ocr', { lines, blocks })
  } catch (e) {
    ctx.log('划选识别失败: ' + (e.stack || e.message))
    if (freeze === f && f.seq === my && !win.isDestroyed()) win.webContents.send('st-ocr', { lines: [], error: e.message })
  }
}

function stopSelect(f) {
  if (!f.selecting) return
  f.selecting = false
  f.seq++   // 还没回来的截屏 / 识别结果作废
  if (f.escGlobal) { try { globalShortcut.unregister('Escape') } catch {}; f.escGlobal = false }
  // 鼠标此刻在输入台的开关上，不穿透；挪开后页面 mousemove 会再报
  if (!f.win.isDestroyed()) f.win.setIgnoreMouseEvents(false)
}

// ---------- 铺满这块屏的窗口 ----------

function closeFreeze() {
  const f = freeze
  if (!f) return
  freeze = null
  if (f.escGlobal) try { globalShortcut.unregister('Escape') } catch {}
  if (!f.win.isDestroyed()) f.win.destroy()
  f.done()
}

async function run() {
  if (freeze) { closeFreeze(); return }   // 定住时再按 = 退出
  if (busy) return
  busy = true
  wire()
  try {
    // 先截一张给输入台的玻璃当背景（窗口还没建，拍到的是真屏幕）
    const { display, image } = await grabDisplay()
    const size = image.getSize()
    const k = size.width / display.bounds.width
    const b = display.bounds
    const win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      show: false, opacity: 0, frame: false, transparent: true, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, enableLargerThanScreen: true, thickFrame: false,
      webPreferences: { preload: path.join(__dirname, 'freeze-preload.js'), contextIsolation: true, backgroundThrottling: false },
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setBounds(b)
    win.setIgnoreMouseEvents(true, { forward: true })   // 输入台以外穿透，页面按鼠标位置再切
    win.showInactive()   // 透明着先显示：页面在可见状态下画第一帧，rAF 也不被降频
    win.setBounds(b)
    excludeFromCapture(win)
    let resolveDone
    const done = new Promise((r) => { resolveDone = r })
    freeze = { win, display, k, done: resolveDone, selecting: false, seq: 0 }
    win.on('closed', () => { if (freeze && freeze.win === win) closeFreeze() })

    win.webContents.once('did-finish-load', () => {
      win.webContents.send('st-init', { w: size.width, h: size.height, bgra: image.toBitmap() })
    })
    win.loadFile(path.join(__dirname, 'freeze.html'))
    busy = false
    await done
  } finally {
    busy = false
  }
}

module.exports = {
  id: 'select-translate',
  name: '选字翻译',
  desc: '玻璃输入台打字中英互译；打开「划选屏幕」定住屏幕划选文字就地翻译',
  icon: '🔤',
  hotkey: 'Alt+W',
  kind: 'action',
  init(c) {
    ctx = c
    ocr.setLog(ctx.log)
    // 预热：PaddleOCR 加载模型 + 显卡按主屏尺寸编译一次（约 1.5 秒）；Windows OCR 进程（截图翻译在用，也是这里的兜底）
    setTimeout(() => {
      const d = screen.getPrimaryDisplay()
      pp.warm(Math.round(d.bounds.width * d.scaleFactor), Math.round(d.bounds.height * d.scaleFactor))
        .catch((e) => ctx.log('PaddleOCR 预热失败: ' + e.message))
      ocr.start().catch((e) => ctx.log('OCR 预热失败: ' + e.message))
    }, 3000)
  },
  run,
  dispose() {
    closeFreeze()
    ocr.stop()
    for (const t of [toZh, toEn]) if (t) t.flushCacheNow()
  },
}
