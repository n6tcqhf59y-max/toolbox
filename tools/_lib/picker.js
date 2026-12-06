// 框选层：把抓到的那一帧铺满该屏（画面"定住"），让用户拖出一块区域。
// 截图 / 录屏 / 录动图共用；选完之后出现哪些按钮由调用方给（buttons）。
//
// openPicker({ display, image, buttons, enterAll, hint, resize })
//   resize: true = 选区定住后可拖边 / 角改大小（录屏用；锁了比例就保持比例）。
//   按钮带 ratios: [...] = 不进按钮条，在屏幕顶部显示「画面比例」比例条（框选一开始就能选，选区前后都能换）。
//   buttons[i] = { id, label, icon, anim?, toast?, primary?, key?, toggle?, on? }
//   toggle: true = 开关按钮，点一下只切换开/关（on 是初始值），不结束框选；结果的 toggles[id] 是最终状态。
//   devices: 'audioinput' = 按钮右侧加 ▾ 选设备（device 是初始设备名，'' = 系统默认）；结果的 devices[id] 是选中的设备名。
//   image 可以直接给 Promise：窗口创建/页面加载和抓屏并行，省一百多毫秒。
//   key 是 Electron 加速键写法（如 'CommandOrControl+C'），有选区时按它 = 点这个按钮；按钮上会显示键帽。
//   可以有多个按钮各带一个 key。keyGlobal: false = 不临时注册（这个键已经是工具自己的全局快捷键，
//   比如截图的 Alt+Q = 翻译），只显示键帽，由调用方收到快捷键时调 pressKey(id)。 → Promise<null | {
//   action,            // 被点的按钮 id
//   rect,              // 选区，DIP，相对该屏左上角 { x, y, width, height }
//   phys,              // 同一选区换成截图的物理像素（可直接 image.crop）
//   ratios,            // 比例按钮的最终值 { id: '16:9' }（'' = 自由）
//   toggles,           // 开关按钮的最终状态 { id: bool }
//   devices,           // 选设备按钮选中的设备名 { id: label }
//   window, close(),   // 框选窗还开着，调用方做完衔接动画后自己 close()
// }>
// Esc / 右键（未选时）/ 窗口被关 → null。

const path = require('path')
const { BrowserWindow, ipcMain, globalShortcut, screen } = require('electron')
const { topLevelWindowRects, excludeFromCapture } = require('./win32')

// 把这块屏上的窗口矩形换成 DIP、相对该屏左上角，并裁到屏内。z 序保持（上面的在前）。
// 必须在框选窗口创建之前取，不然最上面永远是框选窗口自己。
function windowsOn(display) {
  const b = display.bounds, sf = display.scaleFactor
  const o = screen.dipToScreenPoint({ x: b.x, y: b.y })
  const out = []
  for (const r of topLevelWindowRects()) {
    let x1 = (r.x - o.x) / sf, y1 = (r.y - o.y) / sf
    let x2 = x1 + r.width / sf, y2 = y1 + r.height / sf
    x1 = Math.max(0, x1); y1 = Math.max(0, y1); x2 = Math.min(b.width, x2); y2 = Math.min(b.height, y2)
    if (x2 - x1 < 16 || y2 - y1 < 16) continue
    out.push({ x: Math.round(x1), y: Math.round(y1), width: Math.round(x2 - x1), height: Math.round(y2 - y1) })
  }
  return out
}

const pending = new Map() // webContents.id -> (result) => void
const openWins = new Set()

// 等同于在当前开着的框选层上按了按钮 id 的快捷键（没选区时页面自己会忽略）。没有开着的框选层返回 false
function pressKey(id) {
  let hit = false
  for (const w of openWins) if (!w.isDestroyed()) { w.webContents.send('picker-key', id); hit = true }
  return hit
}
let wired = false
function wire() {
  if (wired) return
  wired = true
  ipcMain.on('picker-done', (e, res) => {
    const cb = pending.get(e.sender.id)
    if (cb) cb(res || null)
  })
  // 窗口一创建就以 opacity 0 显示着，页面在"可见"状态下画好截图、出过两帧后发 picker-painted，
  // 这里再调成不透明。
  //   · 防闪：隐藏窗口画的帧不一定被送上屏，直接 show 第一帧是黑底，整屏闪一下黑。
  //   · 提速：隐藏窗口里 requestAnimationFrame 被降频，painted 要等约 2 秒才回来。
  // Esc 只是收起了按钮菜单：撤掉"页面没反应就强关"的兜底
  ipcMain.on('picker-alive', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w) clearTimeout(w.__escTimer)
  })
  ipcMain.on('picker-painted', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed() || w.__revealed) return
    w.__revealed = true
    // 截图和屏幕本来一模一样，再用 ~120ms 把窗口透明度推上去，屏幕上正在动的东西（视频、光标闪烁）
    // 也不会"啪"地定住；推满后告诉页面开始压暗动画
    let i = 0
    const ramp = setInterval(() => {
      if (w.isDestroyed()) return clearInterval(ramp)
      i++
      w.setOpacity(Math.min(1, i / 7))
      if (i >= 7) {
        clearInterval(ramp)
        w.focus()
        w.webContents.send('picker-revealed')
      }
    }, 16)
  })
}

// draw：选区定住后按钮条前面加画图工具（矩形 / 圆圈 / 箭头 / 画笔 / 文字），画过的话结果里带 annotated
//   （页面把截图 + 画的内容合成好的 PNG dataURL，尺寸 = phys），调用方用它代替自己 crop。只有截图开。
function openPicker({ display, image, buttons = [], enterAll = false, hint = '', draw = false, resize = false }) {
  wire()
  return new Promise((resolve, reject) => {
    const b = display.bounds
    let wins = []
    try { wins = windowsOn(display) } catch {}
    const cur = screen.getCursorScreenPoint()
    const cursor = { x: cur.x - b.x, y: cur.y - b.y }
    const w = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      show: false, opacity: 0, frame: false, transparent: false, backgroundColor: '#000000',
      resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
      enableLargerThanScreen: true, thickFrame: false,
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true, backgroundThrottling: false,
      },
    })
    w.setAlwaysOnTop(true, 'screen-saver')
    w.setBounds(b)
    w.showInactive()
    w.setBounds(b) // 跨缩放比的副屏上，第一次 setBounds 会按主屏缩放算错，show 后再校一次
    excludeFromCapture(w)   // 别被别的抓屏（或二次截图）拍进画面
    const wcId = w.webContents.id
    let size = null, k = 1

    const keyAccels = buttons.filter((x) => x.key && x.keyGlobal !== false).map((x) => ({ id: x.id, key: x.key }))
    const unregisterKeys = () => { for (const k of keyAccels) try { globalShortcut.unregister(k.key) } catch {} }
    let settled = false
    const close = () => { if (!w.isDestroyed()) w.destroy() }
    const finish = (res) => {
      if (settled) return
      settled = true
      pending.delete(wcId)
      try { globalShortcut.unregister('Escape') } catch {}
      unregisterKeys()
      if (!res || !res.rect) { close(); resolve(null); return }
      const r = res.rect
      const phys = {
        x: Math.round(r.x * k), y: Math.round(r.y * k),
        width: Math.max(1, Math.round(r.width * k)), height: Math.max(1, Math.round(r.height * k)),
      }
      phys.width = Math.min(phys.width, size.width - phys.x)
      phys.height = Math.min(phys.height, size.height - phys.y)
      resolve({ action: res.action, rect: r, phys, window: w, close, annotated: res.annotated || null, toggles: res.toggles || {}, devices: res.devices || {}, ratios: res.ratios || {} })
    }
    pending.set(wcId, finish)
    openWins.add(w)
    w.on('closed', () => openWins.delete(w))
    w.on('closed', () => finish(null))

    const loaded = new Promise((r) => w.webContents.once('did-finish-load', r))
    w.loadFile(path.join(__dirname, 'picker.html'))
    Promise.all([Promise.resolve(image), loaded]).then(([img]) => {
      if (w.isDestroyed()) return
      size = img.getSize()
      k = size.width / b.width
      w.webContents.send('picker-init', {
        w: size.width, h: size.height, bgra: img.toBitmap(),
        buttons, enterAll, hint, wins, cursor, draw, resize,
      })
    }, (e) => {
      // 抓屏失败：收掉窗口，把错误交给调用方
      settled = true
      pending.delete(wcId)
      try { globalShortcut.unregister('Escape') } catch {}
      unregisterKeys()
      close()
      reject(e)
    })
    // 从别的程序里按的快捷键，焦点不一定抢得过来；Esc 在框选期间临时全局注册兜底
    // 交给页面做淡出动画再退；页面没反应就 500ms 后直接收
    try {
      globalShortcut.register('Escape', () => {
        if (w.isDestroyed()) return
        w.webContents.send('picker-cancel')
        clearTimeout(w.__escTimer)
        w.__escTimer = setTimeout(() => finish(null), 500)
      })
    } catch {}
    // 带 key 的按钮（截图的"复制" = Ctrl+C、"翻译" = Ctrl+Q）同理：框选期间临时占住，交给页面按当前选区执行
    for (const k of keyAccels) {
      try { globalShortcut.register(k.key, () => { if (!w.isDestroyed()) w.webContents.send('picker-key', k.id) }) } catch {}
    }
  })
}

// 预热：软件刚启动时第一次进框选层，GPU 要现编着色器、建全屏分层窗口的合成资源，
// 压暗淡入那几帧会卡 60~140ms（看起来是"抖一下"），之后就有缓存不卡了。
// 所以启动后在后台用一个完全透明、点击穿透、不抢焦点的框选层把整套动画走一遍再关掉，
// 把"第一次"的代价提前付掉。用户看不到也点不到它。
async function warmupPicker(display = screen.getPrimaryDisplay()) {
  wire()
  const b = display.bounds, sf = display.scaleFactor
  const pw = Math.round(b.width * sf), ph = Math.round(b.height * sf)
  const w = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    show: false, opacity: 0, frame: false, transparent: false, backgroundColor: '#000000',
    resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
    enableLargerThanScreen: true, thickFrame: false, focusable: false,
    webPreferences: {
      preload: path.join(__dirname, 'picker-preload.js'),
      contextIsolation: true, backgroundThrottling: false,
    },
  })
  w.__revealed = true // 别让 picker-painted 把它调成不透明
  w.setIgnoreMouseEvents(true)
  w.setBounds(b)
  w.showInactive()
  w.setBounds(b)
  excludeFromCapture(w)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const js = (code) => w.isDestroyed() ? null : w.webContents.executeJavaScript(code).catch(() => null)
  try {
    await new Promise((r) => { w.webContents.once('did-finish-load', r); w.loadFile(path.join(__dirname, 'picker.html')) })
    w.webContents.send('picker-init', {
      w: pw, h: ph, bgra: Buffer.alloc(pw * ph * 4, 0x80),
      buttons: [
        { id: 'a', label: '钉在屏幕上', icon: 'pin', menu: [{ id: 'c', label: '查看', icon: 'history' }] },
        { id: 'b', label: '复制', icon: 'copy', primary: true, key: 'CommandOrControl+C', menu: [{ id: 'd', label: '保存', icon: 'desktop' }] },
      ],
      wins: [{ x: 100, y: 100, width: 600, height: 400 }], cursor: { x: 300, y: 300 },
    })
    await sleep(150)
    await js(`document.body.classList.add('ready')`)            // 压暗淡入
    await sleep(550)
    await js(`updateCand(5, 5)`)                                  // 识别框滑动（clip-path 过渡）
    await sleep(250)
    await js(`r = { x: 200, y: 200, width: 400, height: 300 }; cand = null; draw(); fix(); toggleMenu(document.querySelector('.slot'))`) // 选区 + 按钮条 + 菜单
    await sleep(450)
    await js(`closeMenu(); body.classList.add('leaving', 'closing')`) // 退场淡出
    await sleep(300)
  } finally {
    if (!w.isDestroyed()) w.destroy()
  }
}

module.exports = { openPicker, warmupPicker, pressKey }
