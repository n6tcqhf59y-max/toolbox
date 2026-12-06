// 截图：按快捷键 → 鼠标所在那块屏"定住" → 框选 → 选区锁定、弹出按钮（翻译 / 钉在屏幕上 / 复制）
//   翻译        → 和"钉在屏幕上"一样浮成钉图，接着识别里面的英文、翻成中文原位盖上去（pin.js / translate.js）。
//                 钉图右上角 原文/译文 切换，右键可复制译文
//   复制        → 进剪贴板（选区闪一下）。悬停弹菜单：保存到桌面 / 另存为…
//   钉在屏幕上  → 选区浮起来，变成一个置顶小窗（见 pin.js），并记进钉图历史（history.js）。
//   画图        → 选区定住后按钮条前面的工具：矩形 / 圆圈 / 箭头 / 画笔 / 文字 + 颜色、粗细、撤销（picker 的 draw 选项），
//                 之后复制 / 钉图 / 翻译 / 保存拿到的都是画好的图
//                 历史（钉过 / 复制过的图）：托盘菜单、卡片右键「截图历史…」
// 回车 / Ctrl+C = 复制；框选中再按一次截图快捷键（默认 Alt+Q）= 翻译；Esc / 右键 取消。复制、保存成功在屏幕正上方弹提示（_lib/notice）。

const path = require('path')
const fs = require('fs')
const { app, clipboard, dialog, screen, nativeImage } = require('electron')
const history = require('./history')
const { grabDisplay, displayUnderCursor } = require('../_lib/grab')
const { openPicker, warmupPicker, pressKey } = require('../_lib/picker')
const { openPin, closeAllPins } = require('./pin')
const { showNotice } = require('../_lib/notice')
const translate = require('./translate')

let ctx = null
let busy = false

async function run() {
  if (busy) { pressKey('translate'); return }   // 框选中再按一次截图快捷键 = 翻译（没选区时忽略）
  busy = true
  const hk = ctx.hotkey ? ctx.hotkey() : ''
  try {
    const t0 = Date.now()
    const display = displayUnderCursor()
    // 必须先抓完屏再开框选窗。窗口即使是全透明，一出现悬停菜单/提示也会收掉，
    // 和抓屏并行的话拍到的往往已经是收掉之后的画面。
    // includeOwn：屏幕翻译 / 选字翻译 / 字幕等浮层也要进图；抓完会暂时藏起它们，
    // 结束框选再 restore，避免真窗口盖在定住画面上叠成两层。
    const grabbed = await grabDisplay(display, { includeOwn: true })
    const { image } = grabbed
    ctx.log(`抓屏 ${image.getSize().width}x${image.getSize().height} 用时 ${Date.now() - t0}ms`)
    try {
      const res = await openPicker({
        display, image, draw: true,
        buttons: [
          { id: 'translate', label: '翻译', icon: 'translate', anim: 'lift', ...(hk ? { key: hk, keyGlobal: false } : {}) },
          { id: 'pin', label: '钉在屏幕上', icon: 'pin', anim: 'lift' },
          { id: 'copy', label: '复制', icon: 'copy', anim: 'flash', primary: true, key: 'CommandOrControl+C', menu: [
            { id: 'save-desktop', label: '保存到桌面', icon: 'desktop', anim: 'flash' },
            { id: 'save-as', label: '另存为…', icon: 'folder' },
          ] },
        ],
      })
      if (!res) return
      // 画过图：页面已经把截图和画的内容合成好了（尺寸和 crop 出来的一样）
      let shot = res.annotated ? nativeImage.createFromDataURL(res.annotated) : null
      if (!shot || shot.isEmpty()) shot = image.crop(res.phys)
      if (res.action === 'copy') {
        clipboard.writeImage(shot)
        history.record(shot, res.rect)   // 复制的也进历史（没复制没钉的不留）
        res.close()
        showNotice({ text: '截图已复制到剪贴板', display })
      } else if (res.action === 'pin' || res.action === 'translate') {
        await openPin({ display, rect: res.rect, image: shot, pop: true, translate: res.action === 'translate' })
        res.close()
        history.record(shot, res.rect)
      } else if (res.action === 'save-desktop') {
        res.close()
        const file = uniquePath(app.getPath('desktop'), `截图_${stamp()}.png`)
        try {
          fs.writeFileSync(file, shot.toPNG())
          showNotice({ text: '已保存到桌面', display })
        } catch (e) {
          ctx.log('保存到桌面失败: ' + e.message)
          showNotice({ text: '保存失败：' + e.message, display })
        }
      } else if (res.action === 'save-as') {
        res.close()
        await saveAs(shot, display)
      } else res.close()
    } finally {
      if (grabbed.restore) grabbed.restore()
    }
  } finally {
    busy = false
  }
}

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
function uniquePath(dir, name) {
  let file = path.join(dir, name), i = 2
  while (fs.existsSync(file)) file = path.join(dir, name.replace(/(\.\w+)$/, `_${i++}$1`))
  return file
}

// 另存为：默认目录记住上次选的（userData/screenshot.json），第一次是 图片\工具箱
const cfgFile = () => path.join(app.getPath('userData'), 'screenshot.json')
function loadCfg() { try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) } catch { return {} } }
async function saveAs(shot, display) {
  const cfg = loadCfg()
  let dir = cfg.saveDir && fs.existsSync(cfg.saveDir) ? cfg.saveDir : path.join(app.getPath('pictures'), '工具箱')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const r = await dialog.showSaveDialog({
    title: '截图另存为',
    defaultPath: uniquePath(dir, `截图_${stamp()}.png`),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }, { name: 'JPEG 图片', extensions: ['jpg'] }],
  })
  if (r.canceled || !r.filePath) return
  try {
    fs.writeFileSync(r.filePath, /\.jpe?g$/i.test(r.filePath) ? shot.toJPEG(95) : shot.toPNG())
    try { fs.writeFileSync(cfgFile(), JSON.stringify({ ...cfg, saveDir: path.dirname(r.filePath) })) } catch {}
    showNotice({ text: '已保存：' + path.basename(r.filePath), display })
  } catch (e) {
    ctx.log('另存为失败: ' + e.message)
    showNotice({ text: '保存失败：' + e.message, display })
  }
}

// 历史钉图：点一张 → 按当时的大小重新钉到鼠标所在屏中央（太大就缩到屏幕的 80% 以内）
function openHistoryWindow() {
  history.openHistory({
    onOpen(entry, image, from) {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const b = display.bounds
      const k = Math.min(1, (b.width * 0.8) / entry.width, (b.height * 0.8) / entry.height)
      const w = entry.width * k, h = entry.height * k
      openPin({ display, rect: { x: (b.width - w) / 2, y: (b.height - h) / 2, width: w, height: h }, image, pop: true, from })
    },
  })
}

// 预热：抓一次屏（desktopCapturer 第一次也慢）+ 隐形走一遍框选层动画
let warmed = null
function warmup() {
  if (!warmed) {
    warmed = (async () => {
      const t0 = Date.now()
      try { await grabDisplay() } catch {}
      if (!busy) await warmupPicker()
      ctx.log(`预热完成 ${Date.now() - t0}ms`)
    })()
  }
  return warmed
}

module.exports = {
  id: 'screenshot',
  name: '截图',
  desc: '框选屏幕区域，复制、钉在屏幕上或翻译成中文',
  icon: '✂️',
  hotkey: 'Alt+Q',
  kind: 'action',
  init(c) {
    ctx = c
    translate.setLog(ctx.log)
    // 启动 3 秒后在后台预热一次（见 warmupPicker），第一次按 Alt+Q 就不卡
    setTimeout(() => warmup().catch((e) => ctx.log('预热失败: ' + e.message)), 3000)
  },
  warmup,
  run,
  // 外壳在托盘菜单和卡片右键菜单里列出这些项
  menuItems: [{ id: 'history', label: '截图历史', icon: '🕘' }],
  menuAction(id) { if (id === 'history') openHistoryWindow() },
  dispose() { closeAllPins(); translate.flush() },
}
