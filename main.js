const { app, BrowserWindow, screen, ipcMain, globalShortcut, Tray, Menu, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs')
const koffi = require('koffi')

let win
let tray
let isQuitting = false

// --- verify mode / single instance -----------------------------------------
// 一次性验证实例：独立 userData（自带独立单实例锁），不进托盘，关窗即退出，
// 不写窗口位置。See C:\projects-claude\claude code CLAUDE.md 的铁律。
const IS_VERIFY = !!process.env.TOOLBOX_VERIFY || process.argv.includes('--verify')
if (IS_VERIFY) {
  app.setPath('userData', app.getPath('userData') + '-verify')
}

// 开机自启拉起来的（--autostart）：不弹窗口，只进托盘，快捷键照常可用
const START_HIDDEN = process.argv.includes('--autostart') && !IS_VERIFY

if (!app.requestSingleInstanceLock()) { app.exit(0) }
app.on('second-instance', (_e, argv) => {
  if (argv.includes('--autostart')) return   // 开机启动撞上已经开着的：别把窗口弹出来
  if (win) { win.show(); win.focus() }
})

// --- settings persistence ---------------------------------------------------
const SETTINGS = path.join(app.getPath('userData'), 'settings.json')
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) } catch { return {} }
}
function saveSettings(patch) {
  try { fs.writeFileSync(SETTINGS, JSON.stringify({ ...loadSettings(), ...patch }, null, 2)) }
  catch (e) { console.error('[toolbox] settings save failed', e.message) }
}

// --- tool log ----------------------------------------------------------------
const TOOL_LOG = path.join(app.getPath('userData'), 'toolbox.log')
function toolLog(msg) {
  try {
    const line = new Date().toISOString() + ' ' + msg + '\n'
    fs.appendFileSync(TOOL_LOG, line)
  } catch (e) { /* best effort */ }
  console.log('[tool]', msg)
}

// --- koffi bindings (Windows only) ------------------------------------------
const WDA_EXCLUDEFROMCAPTURE = 0x00000011
const WDA_NONE = 0x00000000
let setWindowDisplayAffinity = null
let getForegroundWindow = null, getForegroundRect = null
let nbGetCursorPos = null, nbGetAsyncKeyState = null
let winmm = null, timeBeginPeriod = null, timeEndPeriod = null
try {
  const user32 = koffi.load('user32.dll')
  setWindowDisplayAffinity = user32.func('int __stdcall SetWindowDisplayAffinity(uint64_t hWnd, uint32_t dwAffinity)')
  const FGRECT = koffi.struct('FGRECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  getForegroundWindow = user32.func('uint64_t __stdcall GetForegroundWindow()')
  getForegroundRect = user32.func('int __stdcall GetWindowRect(uint64_t hWnd, _Out_ FGRECT* r)')
  const NBPOINT = koffi.struct('NBPOINT', { x: 'long', y: 'long' })
  nbGetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ NBPOINT *pt)')
  nbGetAsyncKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)')
} catch (e) {
  console.error('[toolbox] koffi user32 load failed:', e.message)
}
// "What is behind us" probe, for wireBehindWatch()（逐字移植自 claude code/main.js）。
// Walks the z-order DOWN from our own hwnd with GetWindow(GW_HWNDNEXT) — no
// EnumWindows, so no native callback at all, and a full walk of ~400 top-level
// windows measured 0.19ms. GetWindowTextW on another process's window reads the
// cached caption without sending WM_GETTEXT, so a hung app behind us cannot
// block this. DWMWA_CLOAKED filters windows parked on other virtual desktops /
// suspended UWP frames: IsWindowVisible says yes but nothing of them is on screen.
// koffi 的 struct 名是全局注册的，重名会抛错，所以叫 BWRECT 不叫 RECT。
let bwGetWindow = null, bwIsWindowVisible = null, bwIsIconic = null
let bwGetWindowRect = null, bwGetWindowText = null, bwDwmCloaked = null
try {
  const u = koffi.load('user32.dll')
  const dwm = koffi.load('dwmapi.dll')
  koffi.struct('BWRECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  bwGetWindow = u.func('uint64_t __stdcall GetWindow(uint64_t hwnd, uint32_t uCmd)')
  bwIsWindowVisible = u.func('bool __stdcall IsWindowVisible(uint64_t hwnd)')
  bwIsIconic = u.func('bool __stdcall IsIconic(uint64_t hwnd)')
  bwGetWindowRect = u.func('bool __stdcall GetWindowRect(uint64_t hwnd, _Out_ BWRECT *r)')
  bwGetWindowText = u.func('int __stdcall GetWindowTextW(uint64_t hwnd, _Out_ uint16_t *buf, int n)')
  bwDwmCloaked = dwm.func('int __stdcall DwmGetWindowAttribute(uint64_t hwnd, uint32_t attr, _Out_ uint32_t *v, uint32_t cb)')
} catch (e) {
  console.error('[toolbox] behind watch unavailable:', e.message)
}

try {
  winmm = koffi.load('winmm.dll')
  timeBeginPeriod = winmm.func('uint32_t __stdcall timeBeginPeriod(uint32_t uPeriod)')
  timeEndPeriod = winmm.func('uint32_t __stdcall timeEndPeriod(uint32_t uPeriod)')
} catch (e) {
  console.error('[toolbox] winmm unavailable (drag timing may feel less smooth):', e.message)
}

function setAffinity(w, value) {
  if (!setWindowDisplayAffinity) return false
  const hwnd = w.getNativeWindowHandle().readBigUInt64LE(0)
  return !!setWindowDisplayAffinity(hwnd, value)
}
function excludeFromCapture(w) { return setAffinity(w, WDA_EXCLUDEFROMCAPTURE) }
function applyAffinity() { if (win && !win.isDestroyed()) setAffinity(win, WDA_NONE) }

// --- window creation ----------------------------------------------------------
const WIN_MIN_W = 560
const WIN_MIN_H = 420

function loadSavedBounds() {
  const b = loadSettings().winBounds
  if (!b || typeof b.width !== 'number' || typeof b.height !== 'number') return null
  const onScreen = screen.getAllDisplays().some((d) => {
    const wa = d.workArea
    return b.x + b.width > wa.x && b.x < wa.x + wa.width &&
           b.y + b.height > wa.y && b.y < wa.y + wa.height
  })
  return onScreen ? b : null
}
let boundsSaveTimer = null
function saveWindowBoundsSoon() {
  if (!win || win.isDestroyed() || manualMax || win.isMinimized()) return
  clearTimeout(boundsSaveTimer)
  boundsSaveTimer = setTimeout(() => {
    if (!win || win.isDestroyed() || manualMax || win.isMinimized()) return
    saveSettings({ winBounds: win.getBounds() })
  }, 400)
}

function createWindow() {
  const saved = loadSavedBounds()
  win = new BrowserWindow({
    width: saved ? saved.width : 900,
    height: saved ? saved.height : 620,
    x: saved ? saved.x : undefined,
    y: saved ? saved.y : undefined,
    minWidth: WIN_MIN_W,
    minHeight: WIN_MIN_H,
    icon: path.join(__dirname, 'appicon.ico'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    show: !START_HIDDEN,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  applyAffinity()
  if (!process.env.TOOLBOX_NO_EXCLUDE) {
    win.on('show', () => applyAffinity())
  }

  if (!IS_VERIFY) {
    win.on('resize', saveWindowBoundsSoon)
    win.on('move', saveWindowBoundsSoon)
    win.on('close', (e) => {
      clearTimeout(boundsSaveTimer)
      if (!manualMax && !win.isMinimized()) saveSettings({ winBounds: win.getBounds() })
      if (!isQuitting) { e.preventDefault(); win.hide() }
    })
  }

  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    console.error('[toolbox] renderer gone:', details.reason, '- quitting rather than lingering')
    isQuitting = true
    app.quit()
  })

  if (IS_VERIFY) win.setPosition(140, 100)

  win.loadFile('index.html', IS_VERIFY ? { search: 'verify' } : undefined)

  // 验证钩子：capturePage() 能拿到折射 + DOM 合成结果，普通截屏工具看不到
  // （窗口本身被排除出采集），也拿不到 canvas.toDataURL（只有 WebGL 层）。
  if (process.env.TOOLBOX_SHOT) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      try {
        const img = await win.webContents.capturePage()
        fs.writeFileSync(process.env.TOOLBOX_SHOT, img.toPNG())
      } catch (e) { console.error('shot failed', e) }
    }, Number(process.env.TOOLBOX_SHOT_DELAY || 3000)))
  }
}

// --- background snapshot capture ---------------------------------------------
// 一次性快照而非实时采集：焦点回来/前台窗口变化/心跳时截一张桌面图喂给 shader，
// 而不是持续流式采集（省电、不占屏幕唤醒锁，且外部截屏工具能正常工作）。
const AFFINITY_SETTLE_MS = 30
const SNAPSHOT_THROTTLE_MS = 3000
// 背景来源（2026-10-03，跟 Claude Code 同步）：
//   'wallpaper' —— 按系统壁纸设置重新拼出这块屏的纯壁纸（wallpaper-bg.js）：
//                  身后的窗口、桌面图标都不出现；也不截屏，所以没有排除窗口期。
//   'screen'    —— 原来的 desktopCapturer 截屏，代码原样保留；
//                  设环境变量 GLASS_BG_SOURCE=screen 切回去。
const BG_SOURCE = process.env.GLASS_BG_SOURCE === 'screen' ? 'screen' : 'wallpaper'
const wallpaperBg = require('./wallpaper-bg')
// 壁纸模式：上次发出去的那张图的指纹，和正在合成的这张的指纹。见 wallpaper-bg.js 的 virtualKey()。
let wpLastKey = ''
let wpPendingKey = ''
const FOCUS_DWELL_MS = 1200
const BLUR_BACKSTOP_MS = 3000

let snapshotInFlight = null
function captureScreenSnapshot() {
  if (snapshotInFlight) return snapshotInFlight
  snapshotInFlight = doCaptureScreenSnapshot().finally(() => { snapshotInFlight = null })
  return snapshotInFlight
}

async function doCaptureScreenSnapshot() {
  // 壁纸模式：合成而不是截屏，下面那套排除/恢复全部用不上。
  if (BG_SOURCE === 'wallpaper') {
    try {
      // 一张贴图覆盖**所有屏幕**，按窗口在整个桌面上的物理位置去采样
      // （见 'geometry'）：放副屏、跨屏、横跨两块屏都对，跨屏也不用重拼。
      // getVirtual()：按壁纸指纹缓存（内存 + 几个玻璃软件共用的磁盘缓存），
      // 只有壁纸或屏幕布局真的变了才重新合成。
      const v = wallpaperBg.getVirtual()
      wpPendingKey = v.key
      return v.dataURL
    } catch (e) {
      caplog('WALLPAPER compose failed: ' + e.message)
      return null
    }
  }
  const { desktopCapturer } = require('electron')
  const useExclusion = !process.env.TOOLBOX_NO_EXCLUDE && win && !win.isDestroyed() && win.isVisible()
  let excluded = false
  try {
    if (useExclusion) {
      excludeFromCapture(win)
      excluded = true
      await new Promise((r) => setTimeout(r, AFFINITY_SETTLE_MS))
    }
    const b = win && !win.isDestroyed() ? win.getBounds() : null
    const d = b ? screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
                : screen.getPrimaryDisplay()

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(d.size.width * d.scaleFactor),
        height: Math.round(d.size.height * d.scaleFactor),
      },
    })
    const match = sources.find((s) => String(s.display_id) === String(d.id))
    const source = match || sources[0]

    if (excluded) { applyAffinity(); excluded = false }

    if (!source || !source.thumbnail) return null
    const img = source.thumbnail
    return 'data:image/jpeg;base64,' + img.toJPEG(92).toString('base64')
  } catch (e) {
    console.error('[toolbox] captureScreenSnapshot ERROR:', e.message)
    return null
  } finally {
    if (excluded) applyAffinity()
  }
}

// 诊断日志 userData/capture.log：记下每次触发、被节流/跳过的原因、截图耗时。
// 窗口程序的 stdout 没人看，「没刷新」时分不清是没触发、被节流、判为不重叠还是截了没用——
// 所以连「决定不刷新」的那一半也记。每次启动清空，超 1MB 再截断。
// 不能在模块顶层初始化：那时 userData 目录可能还没建，写入会 ENOENT 被吞掉，日志永远是空的。
const CAPLOG_MAX = 1024 * 1024
let caplogPath = null
function caplog(msg) {
  try {
    if (!caplogPath) {
      const dir = app.getPath('userData')
      fs.mkdirSync(dir, { recursive: true })
      caplogPath = path.join(dir, 'capture.log')
      fs.writeFileSync(caplogPath, '')
    } else {
      try { if (fs.statSync(caplogPath).size > CAPLOG_MAX) fs.writeFileSync(caplogPath, '') } catch {}
    }
    fs.appendFileSync(caplogPath, new Date().toISOString().slice(11, 23) + ' ' + msg + '\n')
  } catch {}
}

let snapCapturing = false
let snapLastAt = 0
let snapThrottleTimer = null
let snapLastHash = ''

async function requestSnapshot(reason) {
  if (snapCapturing) { caplog('SKIPPED ' + reason + ' - already capturing'); return }
  // 壁纸模式：焦点/身后窗口/心跳这些触发照旧会来，但身后是什么已经无关，
  // 只有壁纸本身和所在屏幕要紧——两者都没变就跳过。只有首次加载放行（渲染层手上可能没图）；
  // 换屏但指纹没变不用重发：贴图本来就覆盖整个桌面，屏幕矩形也在指纹里。
  if (BG_SOURCE === 'wallpaper' && !/^first-load/.test(reason)) {
    let key = ''
    try { key = wallpaperBg.virtualKey() } catch {}
    if (key && key === wpLastKey) return
  }
  // 节流：只延后，不丢弃（丢弃会让「3 秒内切回来」的那次刷新永远不来）
  // 壁纸模式不节流：没有排除窗口期要保护，重复已经被上面的指纹挡住了；
  // 节流只会让「刚发完图渲染层就重载」那次多显示最多 3 秒纯色。
  const sinceLast = Date.now() - snapLastAt
  if (BG_SOURCE !== 'wallpaper' && snapLastAt && sinceLast < SNAPSHOT_THROTTLE_MS) {
    if (!snapThrottleTimer) {
      snapThrottleTimer = setTimeout(() => {
        snapThrottleTimer = null
        requestSnapshot(reason + '(deferred)')
      }, SNAPSHOT_THROTTLE_MS - sinceLast + 20)
      caplog('THROTTLED ' + reason + ' (' + sinceLast + 'ms since last) -> deferred ' + (SNAPSHOT_THROTTLE_MS - sinceLast + 20) + 'ms')
    } else {
      caplog('THROTTLED ' + reason + ' (' + sinceLast + 'ms since last) -> a deferral is already pending')
    }
    return
  }
  clearTimeout(snapThrottleTimer)
  snapThrottleTimer = null

  snapCapturing = true
  caplog('CAPTURE start (' + reason + ')')
  const startTime = Date.now()
  try {
    const dataURL = await captureScreenSnapshot()
    const hash = dataURL ? require('crypto').createHash('sha1').update(dataURL).digest('hex') : ''
    if (dataURL && reason.startsWith('heartbeat') && hash === snapLastHash) {
      caplog('CAPTURE unchanged (' + reason + '), not sent, ' + (Date.now() - startTime) + 'ms')
    } else if (dataURL && win && !win.isDestroyed()) {
      snapLastHash = hash
      if (BG_SOURCE === 'wallpaper') wpLastKey = wpPendingKey
      caplog('CAPTURE sent to renderer, ' + (Date.now() - startTime) + 'ms, ' + Math.round(dataURL.length / 1024) + 'KB')
      win.webContents.send('background-snapshot', dataURL)
    } else {
      caplog('CAPTURE FAILED dataURL=' + !!dataURL + ' win=' + !!win)
    }
  } catch (e) {
    console.error('[toolbox] requestSnapshot ERROR:', e.message)
  } finally {
    snapCapturing = false
    snapLastAt = Date.now()
  }
}

function wireFocusCapture() {
  let hasFocusedBefore = false
  let lastBlurTime = 0
  let dwellTimer = null
  let backstopTimer = null

  win.on('focus', () => {
    clearTimeout(backstopTimer); backstopTimer = null
    const now = Date.now()
    const timeSinceBlur = now - lastBlurTime
    if (hasFocusedBefore && lastBlurTime > 0 && timeSinceBlur > 300) {
      clearTimeout(dwellTimer)
      dwellTimer = setTimeout(() => { dwellTimer = null; requestSnapshot('focus') }, FOCUS_DWELL_MS)
    }
    hasFocusedBefore = true
  })

  win.on('blur', () => {
    clearTimeout(dwellTimer); dwellTimer = null
    lastBlurTime = Date.now()
    clearTimeout(backstopTimer)
    backstopTimer = setTimeout(() => {
      backstopTimer = null
      if (snapLastAt > lastBlurTime) return
      requestSnapshot('blur-backstop')
    }, BLUR_BACKSTOP_MS)
  })

  win.webContents.on('did-finish-load', () => {
    // 壁纸模式立刻发（多半直接读缓存）：这里每拖一毫秒，玻璃就多显示一毫秒纯色兜底。
    if (BG_SOURCE === 'wallpaper') requestSnapshot('first-load')
    else setTimeout(() => requestSnapshot('first-load'), 500)
  })
}

const FG_POLL_MS = 400
const FG_SETTLE_POLLS = 2
function wireForegroundWatch() {
  if (!getForegroundWindow || !getForegroundRect) return
  let lastKey = null, stable = 0
  const ourPhysicalRect = () => {
    const b = win.getBounds()
    try {
      const r = screen.dipToScreenRect(win, b)
      if (r && r.width > 0) return r
    } catch {}
    const sf = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 }).scaleFactor || 1
    return { x: b.x * sf, y: b.y * sf, width: b.width * sf, height: b.height * sf }
  }
  setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return
    const hwnd = getForegroundWindow()
    if (!hwnd) return
    if (String(hwnd) === String(win.getNativeWindowHandle().readBigUInt64LE(0))) return
    const r = {}
    if (!getForegroundRect(hwnd, r)) return
    const key = hwnd + ':' + r.left + ',' + r.top + ',' + r.right + ',' + r.bottom
    if (key !== lastKey) { lastKey = key; stable = 0; return }
    stable++
    if (stable !== FG_SETTLE_POLLS) return
    const ours = ourPhysicalRect()
    const overlaps = r.left < ours.x + ours.width && r.right > ours.x
                  && r.top < ours.y + ours.height && r.bottom > ours.y
    if (!overlaps) return
    requestSnapshot('foreground-change')
  }, FG_POLL_MS)
}

// --- behind watch（逐字移植自 claude code/main.js wireBehindWatch）-------------
// 前台窗口轮询在「我们自己就是前台」时整个跳过——用户一直待在工具箱里，身后的窗口
// 被挪动/改大小/换内容，玻璃就一直折射旧图（参考项目 2026-09-27 修过的盲区）。
// 这里从本窗口往下走 z 序，给「身后且与我们重叠」的窗口做指纹：几何变了立刻刷，
// 只改标题的限 BW_TITLE_MIN_MS 一次（有的软件标题一直跳），超限挂起、不丢。
const BW_POLL_MS = 500
const BW_TITLE_MIN_MS = 10000
const BW_MAX_WINDOWS = 40   // below this many overlapping windows the rest is buried

function wireBehindWatch() {
  if (!bwGetWindow || !bwGetWindowRect) {
    caplog('BEHIND WATCH DISABLED - koffi bindings missing')
    return
  }
  const GW_HWNDNEXT = 2
  const DWMWA_CLOAKED = 14
  const buf = new Uint16Array(160)
  let lastTrace = ''
  const trace = (s) => { if (s !== lastTrace) { lastTrace = s; caplog('behind: ' + s) } }

  // Fingerprint of the stack below us, split so the caller can tell a geometry
  // change from a caption-only one. 自己进程的窗口（含屏幕翻译浮层）一律不算。
  const scan = (ownHwnd, ours) => {
    const geo = [], titles = []
    const ownSet = new Set(BrowserWindow.getAllWindows().map((w) => {
      try { return String(w.getNativeWindowHandle().readBigUInt64LE(0)) } catch { return '' }
    }))
    let h = bwGetWindow(ownHwnd, GW_HWNDNEXT), guard = 0
    while (h && guard++ < 3000 && geo.length < BW_MAX_WINDOWS) {
      if (!ownSet.has(String(h)) && bwIsWindowVisible(h) && !bwIsIconic(h)) {
        const c = [0]
        if (!(bwDwmCloaked && bwDwmCloaked(h, DWMWA_CLOAKED, c, 4) === 0 && c[0])) {
          const r = {}
          if (bwGetWindowRect(h, r) && r.right > r.left && r.bottom > r.top
              && r.left < ours.x + ours.width && r.right > ours.x
              && r.top < ours.y + ours.height && r.bottom > ours.y) {
            geo.push(h + ':' + r.left + ',' + r.top + ',' + r.right + ',' + r.bottom)
            const n = bwGetWindowText(h, buf, buf.length)
            titles.push(n > 0 ? String.fromCharCode.apply(null, buf.subarray(0, n)) : '')
          }
        }
      }
      h = bwGetWindow(h, GW_HWNDNEXT)
    }
    return { geo: geo.join('|'), title: titles.join('\u0001') }
  }

  let seenKey = null, stable = 0
  let baseGeo = null, baseTitle = null   // what the last refresh we asked for saw
  let titlePending = false, lastTitleFire = 0

  setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) { baseGeo = null; trace('skip - window hidden/minimised'); return }

    let s
    try {
      s = scan(win.getNativeWindowHandle().readBigUInt64LE(0), dipToPhys(win.getBounds()))
    } catch (e) { trace('scan failed: ' + e.message); return }

    // First look (and after a hidden stretch): adopt as baseline.
    // Anything that was already stale then is the focus/first-load path's job.
    if (baseGeo === null) { baseGeo = s.geo; baseTitle = s.title; seenKey = s.geo + '#' + s.title; return }

    const key = s.geo + '#' + s.title
    if (key !== seenKey) { seenKey = key; stable = 0; return }
    if (++stable < FG_SETTLE_POLLS) return

    if (s.geo !== baseGeo) {
      trace('geometry changed -> refresh (' + s.geo.split('|').length + ' windows)')
      baseGeo = s.geo; baseTitle = s.title; titlePending = false
      requestSnapshot('behind-change')
      return
    }
    if (s.title !== baseTitle) { baseTitle = s.title; titlePending = true }
    if (titlePending && Date.now() - lastTitleFire >= BW_TITLE_MIN_MS) {
      titlePending = false
      lastTitleFire = Date.now()
      trace('caption changed -> refresh')
      requestSnapshot('behind-title')
    }
  }, BW_POLL_MS)
}

const HB_INTERVAL_MS = 30000
const HB_IDLE_MIN_S = 2
const HB_IDLE_MAX_S = 300
// 壁纸模式专用：用户换了壁纸（或 Bing/轮播自动换）时刷新。轮询指纹不到 1ms、
// 不截任何东西，间隔短一点也没成本。
function wireWallpaperWatch() {
  if (BG_SOURCE !== 'wallpaper') return
  setInterval(() => {
    if (!win || win.isDestroyed() || snapCapturing || !wpLastKey) return
    let key = ''
    try { key = wallpaperBg.virtualKey() } catch { return }
    if (key && key !== wpLastKey) { caplog('WALLPAPER changed -> refresh'); requestSnapshot('wallpaper-change') }
  }, 3000)
}

function wireHeartbeat() {
  setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return
    if (snapCapturing || Date.now() - snapLastAt < HB_INTERVAL_MS) return
    let idle = 0
    try { idle = require('electron').powerMonitor.getSystemIdleTime() } catch {}
    if (idle < HB_IDLE_MIN_S || idle > HB_IDLE_MAX_S) return
    requestSnapshot('heartbeat')
  }, 2000)
}

function wireDisplayEvents() {
  const onChange = () => {
    if (win && !win.isDestroyed()) { applyAffinity(); requestSnapshot('display-change') }
  }
  screen.on('display-added', onChange)
  screen.on('display-removed', onChange)
  screen.on('display-metrics-changed', onChange)
}

// --- geometry IPC --------------------------------------------------------------
// NOTE: 用 getDisplayNearestPoint 而不是 getPrimaryDisplay ——
// 副屏分辨率/缩放不同、原点也不在 (0,0) 时后者会算错（参考项目里记录过的坑）。
ipcMain.handle('geometry', () => {
  if (!win || win.isDestroyed()) return { winPos: [0, 0], screenSize: [1920, 1080], scaleFactor: 1 }
  const b = win.getBounds()
  const d = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
  // 壁纸模式：贴图是整个虚拟桌面，winPos 取窗口相对桌面原点的物理坐标。
  // （下面的旧算法给的是全局坐标配单块屏尺寸，窗口在副屏时会采样出界。）
  if (BG_SOURCE === 'wallpaper') {
    const v = wallpaperBg.winPosInVirtual(win, b)
    return { winPos: v.winPos, screenSize: v.size, scaleFactor: d.scaleFactor }
  }
  const p = dipToPhys(b)
  return {
    winPos: [Math.round(p.x), Math.round(p.y)],
    screenSize: [Math.round(d.size.width * d.scaleFactor), Math.round(d.size.height * d.scaleFactor)],
    scaleFactor: d.scaleFactor,
  }
})

// --- min / max / close ---------------------------------------------------------
let manualMax = false
let normalBounds = null
function setMaximized(on) {
  if (!win || win.isDestroyed() || on === manualMax) return
  if (on) {
    normalBounds = win.getBounds()
    manualMax = true
    win.setBounds(screen.getDisplayMatching(win.getBounds()).workArea)
  } else {
    manualMax = false
    if (normalBounds) win.setBounds(normalBounds)
  }
  win.webContents.send('win-maxstate', manualMax)
}
ipcMain.handle('win-min', () => win.minimize())
ipcMain.handle('win-max', () => setMaximized(!manualMax))
ipcMain.handle('win-close', () => win.close())
ipcMain.handle('win-bounds', () => (win && !win.isDestroyed() ? win.getBounds() : null))

// --- main-process-driven drag & resize (no snap preview, no neighbor-follow) --
let hiResTimerOn = false
function setHiResTimer(on) {
  if (!timeBeginPeriod || !timeEndPeriod || on === hiResTimerOn) return
  hiResTimerOn = on
  try { (on ? timeBeginPeriod : timeEndPeriod)(1) } catch (e) {}
}

const VK_LBUTTON = 0x01
const WINDRAG_MS = 16
let winDrag = null
let winDragTimer = null
function winDragTimerAt(ms) {
  if (winDragTimer) clearInterval(winDragTimer)
  winDragTimer = setInterval(winDragTick, ms)
  setHiResTimer(true)
}
function winDragStop() {
  if (winDragTimer) { clearInterval(winDragTimer); winDragTimer = null }
  winDrag = null
  setHiResTimer(false)
}
function endWinDrag() {
  const d = winDrag
  winDragStop()
  if (!d) return
  if (d.kind === 'move' && d.live) win.webContents.send('drag-active', false)
}
function dipToPhys(b) {
  try {
    const r = screen.dipToScreenRect(win, b)
    if (r && r.width > 0) return r
  } catch {}
  const sf = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 }).scaleFactor || 1
  return { x: Math.round(b.x * sf), y: Math.round(b.y * sf), width: Math.round(b.width * sf), height: Math.round(b.height * sf) }
}
function physToDip(r) {
  const rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  try {
    const d = screen.screenToDipRect(win, rect)
    if (d && d.width > 0) return d
  } catch {}
  const sf = screen.getDisplayNearestPoint({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }).scaleFactor || 1
  return { x: Math.round(rect.x / sf), y: Math.round(rect.y / sf), width: Math.round(rect.width / sf), height: Math.round(rect.height / sf) }
}
function unmaxUnderCursor(dipPt) {
  const cur = win.getBounds()
  const wa = screen.getDisplayNearestPoint(dipPt).workArea
  const size = normalBounds
    ? { width: normalBounds.width, height: normalBounds.height }
    : { width: Math.min(900, wa.width - 80), height: Math.min(620, wa.height - 80) }
  const ratio = cur.width ? Math.max(0, Math.min(1, (dipPt.x - cur.x) / cur.width)) : 0.5
  const offY = Math.max(0, Math.min(28, dipPt.y - cur.y))
  manualMax = false
  win.setBounds({
    x: Math.round(dipPt.x - ratio * size.width),
    y: Math.max(wa.y, Math.round(dipPt.y - offY)),
    width: size.width, height: size.height,
  })
  win.webContents.send('win-maxstate', false)
}
function winDragTick() {
  if (!winDrag || !win || win.isDestroyed() || !nbGetCursorPos || !nbGetAsyncKeyState) { winDragStop(); return }
  const pt = {}
  if (!nbGetCursorPos(pt)) return
  const lbDown = (nbGetAsyncKeyState(VK_LBUTTON) & 0x8000) !== 0

  if (winDrag.kind === 'move') {
    if (!winDrag.live) {
      if (!lbDown) { endWinDrag(); return }
      if (Math.abs(pt.x - winDrag.sx) < 4 && Math.abs(pt.y - winDrag.sy) < 4) return
      winDrag.live = true
      win.webContents.send('drag-active', true)
      if (manualMax) {
        const dipPt = screen.screenToDipPoint({ x: Math.round(pt.x), y: Math.round(pt.y) })
        unmaxUnderCursor(dipPt)
        winDrag.startBounds = dipToPhys(win.getBounds())
        winDrag.sx = pt.x; winDrag.sy = pt.y
      }
    }
    const b = winDrag.startBounds
    win.setBounds(physToDip({
      x: b.x + (pt.x - winDrag.sx), y: b.y + (pt.y - winDrag.sy),
      width: b.width, height: b.height,
    }))
    if (!lbDown) endWinDrag()
    return
  }

  const dx = pt.x - winDrag.sx, dy = pt.y - winDrag.sy
  const b = winDrag.startBounds
  let { x, y, width, height } = b
  const ed = winDrag.edge
  if (ed.includes('e')) width = b.width + dx
  if (ed.includes('s')) height = b.height + dy
  if (ed.includes('w')) { width = b.width - dx; x = b.x + (b.width - width) }
  if (ed.includes('n')) { height = b.height - dy; y = b.y + (b.height - height) }
  win.setBounds(physToDip({ x, y, width, height }))
  if (!lbDown) endWinDrag()
}
ipcMain.on('move-drag-start', () => {
  if (!win || win.isDestroyed() || !nbGetCursorPos) return
  const pt = {}
  if (!nbGetCursorPos(pt)) return
  winDrag = { kind: 'move', live: false, sx: pt.x, sy: pt.y, startBounds: dipToPhys(win.getBounds()) }
  winDragTimerAt(WINDRAG_MS)
})
ipcMain.on('resize-drag-start', (_e, edge) => {
  if (!win || win.isDestroyed() || !nbGetCursorPos) return
  const pt = {}
  if (!nbGetCursorPos(pt)) return
  winDrag = { kind: 'resize', edge, sx: pt.x, sy: pt.y, startBounds: dipToPhys(win.getBounds()) }
  winDragTimerAt(WINDRAG_MS)
})

// ============================================================================
// 工具插件加载器
// ============================================================================
// tools/<id>/tool.js 导出 { id, name, desc, icon, hotkey?, init, start, stop,
// isOn, dispose }。启动时扫描一次；单个工具 require 失败或运行时抛错都只记日志、
// 不让整个壳崩掉。
const toolStates = new Map() // id -> { mod, on, status, dir }

function discoverTools() {
  const toolsDir = path.join(__dirname, 'tools')
  let entries = []
  try { entries = fs.readdirSync(toolsDir, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const toolFile = path.join(toolsDir, ent.name, 'tool.js')
    if (!fs.existsSync(toolFile)) continue
    try {
      delete require.cache[require.resolve(toolFile)]
      const mod = require(toolFile)
      if (!mod || !mod.id) { toolLog(`工具 ${ent.name} 未导出有效 id，跳过`); continue }
      toolStates.set(mod.id, { mod, on: false, status: '', dir: path.join(toolsDir, ent.name) })
    } catch (e) {
      toolLog(`加载工具 ${ent.name} 失败: ${e.message}`)
    }
  }
  applyToolOrder(loadSettings().toolOrder)
}

// 卡片顺序：用户长按拖动排过的记在 settings.toolOrder（id 数组）。toolStates 是 Map，
// 按插入顺序迭代，所以直接按这个顺序重建它 —— 卡片、托盘菜单、快捷键设置列表都跟着走。
// 不在列表里的（新装的工具）排到最后，保持目录扫描顺序。
function applyToolOrder(order) {
  if (!Array.isArray(order)) return
  const rank = new Map(order.map((id, i) => [id, i]))
  const entries = Array.from(toolStates.entries())
  entries.sort((a, b) => (rank.has(a[0]) ? rank.get(a[0]) : Infinity) - (rank.has(b[0]) ? rank.get(b[0]) : Infinity))
  toolStates.clear()
  for (const [id, st] of entries) toolStates.set(id, st)
}
function setToolOrder(order) {
  if (!Array.isArray(order)) return
  order = order.filter((id) => typeof id === 'string')
  applyToolOrder(order)
  saveSettings({ toolOrder: Array.from(toolStates.keys()) })
  rebuildTrayMenu()
}

function toolCtx(id) {
  return {
    app,
    userData: app.getPath('userData'),
    log: (msg) => toolLog(`[${id}] ${msg}`),
    setStatus: (text) => {
      const st = toolStates.get(id)
      if (!st) return
      st.status = text
      pushToolState(id)
    },
    // 开关型工具报自己在不在运行。点即用的工具卡片颜色就是"在运行"，跟着变
    notifyState: (on) => {
      const st = toolStates.get(id)
      if (!st) return
      st.running = !!on
      if (isInstant(st)) st.on = st.running
      pushToolState(id)
      rebuildTrayMenu()
    },
    mainWindow: () => win,
    // 当前实际注册着的快捷键（用户可能改过 / 清掉了 / 被占用），没有是 ''
    hotkey: () => { const st = toolStates.get(id); return (st && st.hkReg) || '' },
  }
}

function pushToolState(id) {
  const st = toolStates.get(id)
  if (!st || !win || win.isDestroyed()) return
  win.webContents.send('toolbox-state', { id, on: st.on, running: !!st.running, status: st.status, hotkey: st.hotkey })
}

// 两类工具（2026-10 用户要求）：
// ① 带快捷键的（工具导出了 hotkey：截图、选字翻译）：卡片开关 = 启用与否（st.on）：开 = 注册快捷键，
//    关 = 把键还给别的软件（记在 settings.hotkeyOff）；用起来靠快捷键 / 托盘菜单。
// ② 其它工具没有快捷键，点卡片 = 马上用：
//    开关型（默认）：start/stop（st.running），卡片颜色 = 在运行（st.on 跟着 running）；
//    动作型（kind: 'action'，录屏 / 录动图）：run() 执行一次，卡片不留颜色。
const isAction = (st) => st.mod.kind === 'action'
const hasHotkey = (st) => !!st.mod.hotkey
// 有快捷键但点卡片照样马上用（工具导出 instant: true，屏幕翻译 Alt+E）：快捷键一直注册着，不受卡片开关影响
const isInstant = (st) => !hasHotkey(st) || !!st.mod.instant

// 快捷键可在 ☰ → 快捷键设置 里改：st.hotkey = 当前生效的（settings.hotkeys[id] 覆盖工具自带的默认值，
// '' = 用户清掉了）；st.hkReg = 实际注册在系统里的那个（没注册是 null）。
// 录新快捷键期间 hotkeysPaused = true，全部先注销，不然按 Alt+Q 试键会直接触发截图。
let hotkeysPaused = false
const defaultHotkey = (st) => st.mod.hotkey || ''
const wantsHotkey = (st) => !!st.hotkey && (isInstant(st) || st.on) && !hotkeysPaused

function registerHotkey(id) {
  const st = toolStates.get(id)
  if (!st || !st.hotkey || hotkeysPaused) return true
  if (st.hkReg === st.hotkey) return true
  try {
    // 快捷键被别的软件占着时 register 只返回 false、不抛错，得自己查
    const cb = isAction(st) ? () => runTool(id) : () => toggleRun(id)
    if (!globalShortcut.register(st.hotkey, cb)) {
      toolLog(`快捷键 ${st.hotkey} (${id}) 已被其它程序占用`)
      st.status = `快捷键 ${st.hotkey} 被占用`
      return false
    }
    st.hkReg = st.hotkey
    if (st.status.startsWith('快捷键')) st.status = ''
    return true
  } catch (e) {
    toolLog(`注册快捷键 ${st.hotkey} (${id}) 失败: ${e.message}`)
    return false
  }
}
function unregisterHotkey(id) {
  const st = toolStates.get(id)
  if (!st) return
  if (st.hkReg) { try { globalShortcut.unregister(st.hkReg) } catch {} }
  st.hkReg = null
  if (st.status.startsWith('快捷键')) st.status = ''
}

// 改快捷键：accel = 新的（Electron 加速键写法）；null = 恢复默认；'' = 不用快捷键。
// 先查和别的工具撞没撞、能不能注册（被别的程序占着 register 会返回 false），都过了才保存生效。
function normAccel(a) { return String(a || '').toLowerCase().replace(/commandorcontrol|cmdorctrl|control/g, 'ctrl').split('+').sort().join('+') }
function setToolHotkey(id, accel) {
  const st = toolStates.get(id)
  if (!st) return { ok: false, error: '没有这个工具' }
  if (!hasHotkey(st)) return { ok: false, error: '这个工具点卡片直接用，不设快捷键' }
  const next = accel === null ? defaultHotkey(st) : String(accel || '')
  if (next) {
    for (const [oid, o] of toolStates) {
      if (oid !== id && o.hotkey && normAccel(o.hotkey) === normAccel(next)) return { ok: false, error: `和「${o.mod.name || oid}」的快捷键冲突` }
    }
    // 恢复默认不查占用：默认键被别的程序占着也照样存回去（卡片上会显示"快捷键被占用"），不然永远恢复不了
    if (st.hkReg !== next && accel !== null) {
      let free
      try { free = globalShortcut.register(next, () => {}) } catch (e) { return { ok: false, error: '这个组合不能用作快捷键' } }
      if (!free) return { ok: false, error: '这个组合已被其它程序占用' }
      try { globalShortcut.unregister(next) } catch {}
    }
  }
  unregisterHotkey(id)
  st.hotkey = next
  if (wantsHotkey(st)) registerHotkey(id)
  const map = loadSettings().hotkeys || {}
  if (next === defaultHotkey(st)) delete map[id]; else map[id] = next
  saveSettings({ hotkeys: map })
  toolLog(`快捷键 ${id} → ${next || '（无）'}`)
  pushToolState(id)
  rebuildTrayMenu()
  return { ok: true, hotkey: next }
}

function setHotkeysPaused(on) {
  hotkeysPaused = !!on
  for (const [id, st] of toolStates) {
    if (hotkeysPaused) unregisterHotkey(id)
    else if (wantsHotkey(st)) registerHotkey(id)
  }
}

function initTools() {
  const off = loadSettings().hotkeyOff || {}
  const custom = loadSettings().hotkeys || {}
  for (const [id, st] of toolStates) {
    // 没有默认快捷键的工具一律不注册（以前给它们改过的快捷键也不再生效）
    st.hotkey = hasHotkey(st) ? (id in custom ? custom[id] : defaultHotkey(st)) : ''
    st.hkReg = null
    try {
      if (typeof st.mod.init === 'function') st.mod.init(toolCtx(id))
    } catch (e) {
      toolLog(`初始化工具 ${id} 失败: ${e.message}`)
    }
    st.running = false
    st.on = isInstant(st) ? false : !off[id]
    if (wantsHotkey(st)) registerHotkey(id)
  }
}

// 动作型工具执行一次。从卡片点进来时先把主窗口藏起来（不然截图/录屏会拍到它），
// run() 的 promise 结束（截完 / 录完 / 取消）再放回来。
async function runTool(id, opts = {}) {
  const st = toolStates.get(id)
  if (!st || typeof st.mod.run !== 'function') return
  let hid = false
  if (opts.fromCard && win && !win.isDestroyed() && win.isVisible()) {
    win.hide(); hid = true
    await new Promise((r) => setTimeout(r, 220))  // 等 DWM 把窗口真的撤掉
  }
  try { await st.mod.run(opts) }
  catch (e) { toolLog(`执行工具 ${id} 出错: ${e.stack || e.message}`) }
  finally {
    if (hid && win && !win.isDestroyed()) win.show()
  }
}

// 点卡片。带快捷键的：启用 / 停用（快捷键注册与否），停用正在运行的开关型工具时一并停掉。
// 其它工具：马上用——动作型执行一次（先藏主窗口，免得框选 / 录屏拍到它），开关型启动 / 停止。
async function toggleTool(id) {
  const st = toolStates.get(id)
  if (!st) return null
  if (isInstant(st)) {
    if (isAction(st)) { runTool(id, { fromCard: true }); return { id, on: false, status: st.status } }
    const r = await toggleRun(id)
    return r
  }
  st.on = !st.on
  if (st.on) registerHotkey(id); else unregisterHotkey(id)
  if (!st.on && st.running && !isAction(st)) await toggleRun(id)
  const off = loadSettings().hotkeyOff || {}
  if (st.on) delete off[id]; else off[id] = true
  saveSettings({ hotkeyOff: off })
  pushToolState(id)
  rebuildTrayMenu()
  return { id, on: st.on, status: st.status }
}

// 开关型工具的启动 / 停止（快捷键、托盘菜单）
async function toggleRun(id) {
  const st = toolStates.get(id)
  if (!st || isAction(st)) return null
  try {
    if (st.running) {
      if (typeof st.mod.stop === 'function') await st.mod.stop()
      st.running = false
    } else {
      if (typeof st.mod.start === 'function') await st.mod.start()
      st.running = true
    }
    if (typeof st.mod.isOn === 'function') {
      try { st.running = !!st.mod.isOn() } catch {}
    }
  } catch (e) {
    toolLog(`切换工具 ${id} 出错: ${e.message}`)
  }
  if (isInstant(st)) st.on = !!st.running
  pushToolState(id)
  rebuildTrayMenu()
  return { id, on: st.on, running: !!st.running, status: st.status }
}

ipcMain.handle('toolbox-list', () => {
  return Array.from(toolStates.entries()).map(([id, st]) => ({
    id,
    name: st.mod.name || id,
    desc: st.mod.desc || '',
    icon: st.mod.icon || '🧩',
    hotkey: st.hotkey || '',
    defaultHotkey: defaultHotkey(st),
    kind: st.mod.kind || 'toggle',
    menu: Array.isArray(st.mod.menuItems) && typeof st.mod.menuAction === 'function' ? st.mod.menuItems : [],
    instant: isInstant(st),   // 点卡片 = 马上用
    on: st.on,
    running: !!st.running,
    status: st.status,
  }))
})
// 工具导出 menuItems / menuAction 时，托盘菜单和卡片右键菜单多出这些项
function toolMenuItems(id, st) {
  if (!Array.isArray(st.mod.menuItems) || typeof st.mod.menuAction !== 'function') return []
  return st.mod.menuItems.map((m) => ({
    label: '    ' + m.label + '…',
    click: () => { try { st.mod.menuAction(m.id) } catch (e) { console.error('菜单项失败: ' + e.message) } },
  }))
}
// 卡片右键菜单由页面自己画（玻璃 + 动效），这里只执行被点的那项
ipcMain.handle('toolbox-menu-action', (_e, id, itemId) => {
  const st = toolStates.get(id)
  if (!st || typeof st.mod.menuAction !== 'function') return
  try { st.mod.menuAction(itemId) } catch (e) { console.error('菜单项失败: ' + e.message) }
})
ipcMain.handle('toolbox-toggle', (_e, id) => toggleTool(id))
ipcMain.handle('toolbox-run', (_e, id) => { runTool(id, { fromCard: true }) })
ipcMain.handle('toolbox-set-hotkey', (_e, id, accel) => setToolHotkey(id, accel))
ipcMain.handle('toolbox-set-order', (_e, order) => { setToolOrder(order) })
ipcMain.handle('toolbox-pause-hotkeys', (_e, on) => { setHotkeysPaused(on) })
ipcMain.handle('toolbox-get-autostart', () => getAutostart())
ipcMain.handle('toolbox-set-autostart', (_e, on) => setAutostart(on))

// --- 开机启动 ----------------------------------------------------------------
// 写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run（Electron 的 setLoginItemSettings），
// 命令行 = Toolbox.exe（改过名的 electron.exe，和 启动工具箱.vbs 同一个）+ 应用目录 + --autostart。
// exe 固定优先取 Toolbox.exe，不随这次是谁启动的而变（关的时候 path 要和开的时候一致才删得掉）。
// --verify 实例不碰注册表，免得验证脚本改掉真实的开机启动。
function loginItem() {
  const dir = path.dirname(process.execPath)
  const branded = path.join(dir, 'Toolbox.exe')
  return { path: fs.existsSync(branded) ? branded : process.execPath, args: [app.getAppPath(), '--autostart'] }
}
// 读状态按启动项名字找，不用 openAtLogin：Electron 34 读回 Run 值时只解析出第一个参数（--autostart 丢了），
// 和写入的 args 永远对不上，openAtLogin 恒为 false。enabled 同时反映任务管理器「启动应用」里有没有被禁用。
function getAutostart() {
  if (IS_VERIFY) return false
  try {
    const it = app.getLoginItemSettings(loginItem()).launchItems.find((x) => x.name === 'Toolbox')
    return !!(it && it.enabled)
  } catch { return false }
}
function setAutostart(on) {
  if (IS_VERIFY) return false
  app.setLoginItemSettings({ openAtLogin: !!on, ...loginItem(), name: 'Toolbox' })
  rebuildTrayMenu()   // 托盘菜单里的勾跟着变（☰ 菜单每次打开都会重新读，不用推）
  return getAutostart()
}

function disposeTools() {
  for (const [id, st] of toolStates) {
    try { if (typeof st.mod.dispose === 'function') st.mod.dispose() }
    catch (e) { toolLog(`销毁工具 ${id} 出错: ${e.message}`) }
  }
}

// --- tray ------------------------------------------------------------------
function createTray() {
  const px = { 1: 16, 1.25: 20, 1.5: 24 }[screen.getPrimaryDisplay().scaleFactor] || 32
  let icon = nativeImage.createFromPath(path.join(__dirname, `tray-${px}.png`))
  if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'tray.png'))
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon)
  tray.setToolTip('工具箱')
  rebuildTrayMenu()
  tray.on('click', () => { if (win.isVisible()) win.hide(); else { win.show(); win.focus() } })
  tray.on('double-click', () => { win.show(); win.focus() })
}
function rebuildTrayMenu() {
  if (!tray) return
  const toolItems = Array.from(toolStates.entries()).map(([id, st]) => {
    const label = (st.mod.name || id) + (st.hotkey ? `  ${st.hotkey}` : '')
    if (isAction(st)) return { label, click: () => runTool(id) }
    return { label, type: 'checkbox', checked: !!st.running, click: () => toggleRun(id) }
  }).flatMap((item, i) => {
    const [id, st] = Array.from(toolStates.entries())[i]
    return [item, ...toolMenuItems(id, st)]
  })
  const menu = Menu.buildFromTemplate([
    ...toolItems,
    { type: 'separator' },
    { label: '开机启动', type: 'checkbox', checked: getAutostart(), click: (it) => setAutostart(it.checked) },
    { label: '显示工具箱', click: () => { win.show(); win.focus() } },
    { label: '退出', click: () => { isQuitting = true; app.quit() } },
  ])
  tray.setContextMenu(menu)
}

// --- app lifecycle -----------------------------------------------------------
app.whenReady().then(() => {
  createWindow()
  wireDisplayEvents()
  wireFocusCapture()
  wireForegroundWatch()
  wireBehindWatch()
  wireHeartbeat()
  wireWallpaperWatch()
  discoverTools()
  initTools()
  if (!IS_VERIFY) createTray()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') { isQuitting = true; app.quit() }
})

app.on('before-quit', () => {
  isQuitting = true
  disposeTools()
})
app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})
