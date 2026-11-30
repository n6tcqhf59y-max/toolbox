// 视频下载器：一个窗口，用户填视频地址（可一次贴多个），每条一行进度条。
//   ① 先直接下（yt-dlp）：浏览器助手连着就先向它要这个网站的登录 cookie（写成 cookies.txt 给 yt-dlp，下完删），
//      需要登录 / 会员的清晰度也能下；最多同时下 2 个。
//   ② 直接下不了 → 自动转缓存：默认在工具箱自己起的**无头浏览器**（headless.js，看不见窗口）里打开视频页，
//      登录信息从用户平时的浏览器拿（浏览器助手 cookies-all）灌进去；无头起不来 / 拿不到视频 → 退回让用户浏览器里的助手
//      开一个不抢焦点的小窗口（后台标签页里的静音视频会被浏览器暂停，所以要单独一个看得见的窗口）。
//      页面直接放文件就带 cookie 直接下；否则静音 16 倍速补全缓存 → 取回来拼成 mp4，完了关掉窗口。
//      可见窗口最多同时 3 个（每个条目自己的独立窗口，位置相对保存的基准错开）；无头仍一次只跑 1 个。无头和可见窗口可以同时进行。
//      「显示页面」：条目上的开关。还没进无头就改走可见窗口；已经在 --headless=new 里跑着则先提示进度可能中断，
//      停掉无头取缓存再打开同一地址（两边不同时写缓存）。关浏览窗口不取消下载，拦截关闭后和「隐藏页面」一样缩到任务栏。
// 窗口 = 选字翻译输入台那套玻璃（downloader.html 里的 WebGL shader，背景用主窗口同一张壁纸贴图 wallpaper-bg.js，按窗口位置采样），
// 置顶、不进任务栏、标题栏拖动（主进程 8ms 跟鼠标）、窗口尺寸跟着面板内容走（页面报 bounds）、面板外的透明边鼠标穿透。
// 「—」缩成一个胶囊小部件（还有几个在下载 / 已全部完成），✕ = 藏起来并清空已完成的记录（列表不落盘，2026-10 用户要求：关了就清空），
// 正在下的照常下、重开还在，后台下完弹右下角提示；工具 dispose 才取消全部。保存目录、清晰度、窗口位置按 media-grab.json 的 video 存。
//
// openDownloader({ ctx, onClosed }) → { show(), hide(), visible(), dispose() }

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { BrowserWindow, ipcMain, screen, shell, dialog, app } = require('electron')
const ytdlp = require('./ytdlp')
const bridge = require('./ext-bridge')
const headless = require('./headless')
const { muxCache } = require('./mse-mux')
const { createCacheSlots, staggerBounds, MAX_CACHE_VISIBLE } = require('./cache-slots')
const { niceTitle, safeName, freeName } = require('./names')
const { showToast } = require('../toast')
const { installedBrowsers, installHelper } = require('./ext-installer')
const wallpaperBg = require('../../../wallpaper-bg')
const {
  excludeFromCapture, snapshotBrowserWindows, waitNewBrowserWindow,
  watchBrowserWindow, unwatchBrowserWindow, unwatchAllBrowserWindows,
  setWindowRect, restoreIfMinimized, isWindowAlive,
  getWindowRect, minimizeWindow, isWindowMinimized,
} = require('../win32')

const MAX_DIRECT = 2
// 和 downloader.html 里的一致：窗口四周透明边（放投影）、面板宽、初始高
const PAD = 32, FULL_W = 400, INIT_H = 300
const FINISHED = ['done', 'failed', 'canceled']
const prefsFile = (ud) => path.join(ud, 'media-grab.json')
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return '' } }
const isUrl = (u) => /^https?:\/\/\S+$/i.test(u)

function loadPrefs(ud) { try { return JSON.parse(fs.readFileSync(prefsFile(ud), 'utf8')).video || {} } catch { return {} } }
function savePrefs(ud, patch) {
  let all = {}
  try { all = JSON.parse(fs.readFileSync(prefsFile(ud), 'utf8')) } catch {}
  all.video = { ...(all.video || {}), ...patch }
  try { fs.writeFileSync(prefsFile(ud), JSON.stringify(all, null, 2)) } catch {}
}

// 地址框里贴的东西 → 一个个地址（抖音分享文案「7.43 复制打开抖音… https://v.douyin.com/xxx/ …」也能抠出来）
function pickUrls(text) {
  const out = []
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s"'<>，。、）)】]+/gi)) {
    const u = m[0].replace(/[.,;!?]+$/, '')
    if (!out.includes(u)) out.push(u)
  }
  return out
}

// cookie 列表 → Netscape cookies.txt（yt-dlp --cookies 认的格式）
function writeCookieFile(file, list) {
  const lines = ['# Netscape HTTP Cookie File']
  for (const c of list) {
    const dom = c.hostOnly ? c.domain.replace(/^\./, '') : (c.domain.startsWith('.') ? c.domain : '.' + c.domain)
    lines.push([dom, c.hostOnly ? 'FALSE' : 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', c.exp || 0, c.name, c.value].join('\t'))
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n') + '\n')
}

let wired = false
let current = null   // 只有一个下载器
function wire() {
  if (wired) return
  wired = true
  ipcMain.on('vd-action', (e, a) => { if (current && current.wcId === e.sender.id) current.action(a || {}) })
}

function openDownloader({ ctx, onClosed }) {
  wire()
  if (current) { current.show(); return current }
  const ud = ctx.userData, log = ctx.log
  const desktop = app.getPath('desktop')
  bridge.start({ userData: ud, log })

  // ---- 状态 ----
  const prefs = loadPrefs(ud)
  const st = {
    saveDir: prefs.saveDir && fs.existsSync(prefs.saveDir) ? prefs.saveDir : '',
    quality: +prefs.quality || 0,
    items: [],
  }
  try { fs.unlinkSync(path.join(ud, 'video-downloads.json')) } catch {}   // 旧版落盘的列表，现在不留记录了
  const saveDir = () => st.saveDir || desktop
  const jobs = new Map()   // item id → { cancel() }

  // ---- 窗口 ----
  const W0 = FULL_W + PAD * 2, H0 = INIT_H + PAD * 2
  const cur = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  let x, y
  const saved = prefs.pos
  if (saved && screen.getAllDisplays().some((d) => {
    const b = d.workArea
    return saved.x >= b.x - W0 / 2 && saved.x <= b.x + b.width - W0 / 2 && saved.y >= b.y - PAD && saved.y <= b.y + b.height - 80
  })) { x = saved.x; y = saved.y }
  else { const wa = cur.workArea; x = wa.x + wa.width - W0 - 24; y = wa.y + Math.round((wa.height - H0) / 2) - 60 }
  const win = new BrowserWindow({
    x, y, width: W0, height: H0, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false,
    title: '视频下载', icon: path.join(__dirname, '..', '..', '..', 'appicon.ico'),
    webPreferences: { preload: path.join(__dirname, 'downloader-preload.js'), contextIsolation: true, backgroundThrottling: false },
  })
  win.setAlwaysOnTop(true, 'floating')
  win.loadFile(path.join(__dirname, 'downloader.html'))
  const wcId = win.webContents.id
  let shown = true   // 窗口"该不该显示"（第一次打开要等页面好了才真的显示，卡片状态按这个报）
  let loaded = false

  // 壁纸贴图 + 窗口在贴图里的位置（主窗口同一套，见 main.js 'geometry'）
  let bgKey = ''
  function pushBg() {
    if (win.isDestroyed()) return
    try {
      const v = wallpaperBg.getVirtual()
      if (v.key === bgKey) return
      bgKey = v.key
      win.webContents.send('vd-bg', { dataURL: v.dataURL })
    } catch (e) { log('下载器壁纸贴图失败：' + e.message) }
  }
  let lastGeo = ''
  function pushGeo() {
    if (win.isDestroyed()) return
    const b = win.getBounds()
    const v = wallpaperBg.winPosInVirtual(win, b)
    const g = { winPos: v.winPos, screenSize: v.size }
    const k = JSON.stringify(g)
    if (k === lastGeo) return
    lastGeo = k
    win.webContents.send('vd-geo', g)
  }
  win.on('move', pushGeo); win.on('resize', pushGeo)
  const onDisplay = () => { bgKey = ''; pushBg(); lastGeo = ''; pushGeo() }
  screen.on('display-metrics-changed', onDisplay); screen.on('display-added', onDisplay); screen.on('display-removed', onDisplay)
  const bgTimer = setInterval(() => { if (!win.isDestroyed() && win.isVisible()) pushBg() }, 5000)   // 换了壁纸跟着换（指纹不到 1ms）

  function reveal() {
    if (win.isDestroyed() || !loaded) return
    win.show(); win.focus()
    excludeFromCapture(win)   // show 后系统会重置显示亲和性
    pushGeo()
    win.webContents.send('vd-reveal')
  }
  win.webContents.on('did-finish-load', () => { loaded = true; bgKey = ''; lastGeo = ''; pushBg(); pushGeo(); push(true); if (shown) reveal() })   // 页面重载也要重发贴图

  // 页面报面板尺寸 → 窗口跟着改（左上角不动）
  function setSize(w, h) {
    if (win.isDestroyed()) return
    const b = win.getBounds()
    w = Math.round(w); h = Math.round(h)
    if (b.width === w && b.height === h) return
    win.setBounds({ x: b.x, y: b.y, width: w, height: h })
  }
  // 拖动：主进程 8ms 跟鼠标（页面 -webkit-app-region 在透明窗口上拖不稳）
  let dragTimer = null
  function drag(on) {
    clearInterval(dragTimer); dragTimer = null
    if (win.isDestroyed()) return
    if (!on) { const b = win.getBounds(); savePrefs(ud, { pos: { x: b.x, y: b.y } }); return }
    const c0 = screen.getCursorScreenPoint(), b0 = win.getBounds()
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return clearInterval(dragTimer)
      const c = screen.getCursorScreenPoint(), b = win.getBounds()
      win.setBounds({ x: b0.x + c.x - c0.x, y: b0.y + c.y - c0.y, width: b.width, height: b.height })
    }, 8)
  }

  let lastPush = 0, pushTimer = null
  function push(now) {
    if (win.isDestroyed()) return
    const t = Date.now()
    if (!now && t - lastPush < 150) { clearTimeout(pushTimer); pushTimer = setTimeout(() => push(true), 150); return }
    lastPush = t
    const browsers = bridge.connectedBrowsers()
    win.webContents.send('vd-state', {
      saveDir: saveDir(), saveDirLabel: st.saveDir ? (path.basename(st.saveDir) || st.saveDir) : '桌面', quality: st.quality,
      login: browsers.length ? { ok: true, browser: browsers[0] }
        : { ok: false, everSeen: bridge.state().everSeen, installable: installedBrowsers(), installing: install ? install.browser : '', step: install ? install.step : '', error: installError, hint: helperHint },
      items: st.items.map(({ id, url, title, host, state, pct, speed, eta, note, file, error, route, pageView }) =>
        ({ id, url, title, host, state, pct, speed, eta, note, file: file ? path.basename(file) : '', error, route, pageView: pageView || '' })),
    })
  }
  const loginTimer = setInterval(() => push(), 2000)   // 浏览器助手连上 / 断开时更新顶上的登录提示

  // ---- 装浏览器助手（顶上那条提示里的按钮）----
  // 没连上助手时提示默认不显示（公开视频走直接下 / 无头浏览器，根本用不上助手，2026-10 用户实测卸了扩展照样能下）；
  // 只有碰到装上助手才解得开的失败（要登录、无头拿不到视频退不回小窗口）才把 helperHint 挂上去，清掉失败记录就收起
  let install = null, installError = '', helperHint = ''
  const needHelper = (msg) => /可能要登录|装上浏览器助手/.test(msg || '')
  async function startInstall(browser) {
    if (install) return
    installError = ''
    install = { browser, step: '' }
    const h = installHelper({ browser, dir: bridge.state().dir, log, onStep: (t) => { if (install) { install.step = t; push(true) } } })
    install.kill = h.kill
    push(true)
    const r = await h.done
    if (!r.ok) { installError = `自动安装没成功：${r.error}`; install = null; push(true); return }
    install.step = '装好了，等助手连上…'
    push(true)
    for (let i = 0; i < 20 && !bridge.connectedBrowsers().length; i++) await new Promise((res) => setTimeout(res, 1000))
    if (!bridge.connectedBrowsers().length) installError = '装好了但助手没连上：到扩展页看看它是不是开着'
    install = null
    push(true)
  }

  function update(it, patch) { Object.assign(it, patch); push() }

  // ---- 调度：直接下最多 2 个并行；转缓存可见窗口最多 3 个、无头一次 1 个，两路可同时跑 ----
  const cacheQueue = []
  const cacheSlots = createCacheSlots({ onFreed() { queueMicrotask(pump) } })
  function pump() {
    const running = st.items.filter((x) => ['probing', 'downloading'].includes(x.state) && x.route !== 'cache').length
    let free = MAX_DIRECT - running
    for (const it of st.items.slice().reverse()) {    // 先加的先下
      if (free <= 0) break
      if (it.state === 'queued') { free--; runDirect(it) }
    }
    for (let i = 0; i < cacheQueue.length; ) {
      const it = cacheQueue[i]
      if (it.state !== 'waitcache') { cacheQueue.splice(i, 1); continue }
      const kind = cacheSlots.wantsVisible(it) ? 'visible' : 'headless'
      if (!cacheSlots.tryAcquire(kind)) {
        if (kind === 'visible' && !/等待可见窗口名额/.test(it.note || '')) {
          update(it, { note: '等待可见窗口名额（最多同时 3 个）…' })
        }
        i++
        continue
      }
      cacheQueue.splice(i, 1)
      runCache(it, kind).finally(() => pump())
    }
  }

  function addUrls(text) {
    const urls = pickUrls(text)
    if (!urls.length) return 0
    for (const url of urls) {
      st.items.unshift({ id: crypto.randomBytes(5).toString('hex'), url, title: '', host: hostOf(url), state: 'queued', pct: 0, note: '排队中', at: Date.now(), dir: saveDir() })
    }
    push(true); pump()
    return urls.length
  }

  async function getCookies(it) {
    const list = await bridge.cookieList(it.url)
    if (!list || !list.length) return ''
    const file = path.join(ud, 'media-cookies', it.id + '.txt')
    try { writeCookieFile(file, list); return file } catch { return '' }
  }
  const rmFile = (f) => { if (f) try { fs.unlinkSync(f) } catch {} }

  // ① 直接下
  async function runDirect(it) {
    let canceled = false, cur = null, cookies = ''
    jobs.set(it.id, { cancel() { canceled = true; if (cur) cur.cancel() } })
    update(it, { state: 'probing', route: 'direct', pct: 0, speed: '', eta: '', error: '', note: '解析中…' })
    try {
      if (!fs.existsSync(ytdlp.exePath(ud))) {
        update(it, { note: '第一次使用，正在下载组件 yt-dlp…' })
        await ytdlp.ensure(ud, (p) => update(it, { pct: p }))
      }
      cookies = await getCookies(it)
      if (canceled) return finishCanceled(it)
      cur = ytdlp.probe(ud, it.url, { cookies })
      let info = null, perr = null
      try { info = await cur.done } catch (e) { perr = e }
      if (canceled) return finishCanceled(it)
      if (info && !info.isLive && info.hasVideo) {
        update(it, { title: info.title || it.title, state: 'downloading', note: '下载中', pct: 0 })
        cur = ytdlp.download(ud, {
          url: it.url, mode: 'video', height: st.quality, dir: it.dir || saveDir(), cookies,
          onProgress: (p) => {
            const part = p.part === '合并' ? '合并画面和声音…' : p.part === '转码' ? '转码中…' : p.part === '声音' ? '下载声音' : '下载中'
            update(it, { pct: p.pct, speed: p.speed, eta: p.eta, note: part })
          },
        })
        const r = await cur.done
        if (canceled || r.canceled) return finishCanceled(it)
        if (r.ok) return finishDone(it, r.file, '直接下载')
        log(`直接下载失败 ${it.url}: ${r.raw || r.error}`)
        toCache(it, r.error)
      } else {
        const why = info ? (info.isLive ? '这是直播' : '没有视频画面') : (perr && perr.message) || '解析失败'
        log(`解析失败 ${it.url}: ${perr ? perr.raw || perr.message : why}`)
        toCache(it, why)
      }
    } catch (e) {
      if (canceled) return finishCanceled(it)
      update(it, { state: 'failed', error: e.message, note: '' })
    } finally {
      rmFile(cookies)
      jobs.delete(it.id)
      pump()
    }
  }

  // 直接下不了 → 排进缓存队列（本机没有 Edge / Chrome 起无头、又没连上助手，就只能失败）
  function toCache(it, why) {
    if (!bridge.connectedBrowsers().length && !headless.available()) {
      helperHint = '本机没找到 Edge / Chrome，没法在后台打开网页'
      update(it, { state: 'failed', note: '', error: `直接下载不了（${why}）。装上浏览器助手（窗口顶上的按钮）就能改读网页缓存，装好后点重试` })
      return
    }
    update(it, { state: 'waitcache', route: 'cache', pct: 0, speed: '', eta: '', note: `直接下载不了（${why}），排队转缓存下载…` })
    cacheQueue.push(it)
  }

  const rawTabId = (o) => (o && o.tabId != null ? +String(o.tabId).split('|')[1] : undefined)
  function dipToPhys(b) {
    try {
      const r = screen.dipToScreenRect(null, { x: b.left, y: b.top, width: b.width, height: b.height })
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    } catch { return { x: b.left, y: b.top, width: b.width, height: b.height } }
  }
  function physToDip(r) {
    try {
      const d = screen.screenToDipRect(null, { x: r.x, y: r.y, width: r.width, height: r.height })
      return { left: d.x, top: d.y, width: d.width, height: d.height }
    } catch { return { left: r.x, top: r.y, width: r.width, height: r.height } }
  }
  function defaultPageBounds() {
    const wa = screen.getPrimaryDisplay().workArea
    const width = Math.min(1280, Math.max(960, Math.round(wa.width * 0.72)))
    const height = Math.min(860, Math.max(640, Math.round(wa.height * 0.78)))
    return { left: wa.x + Math.round((wa.width - width) / 2), top: wa.y + Math.round((wa.height - height) / 2), width, height }
  }
  function savedPageBounds() {
    const p = loadPrefs(ud).pageWin
    if (p && p.width >= 640 && p.height >= 480) {
      const ok = screen.getAllDisplays().some((d) => {
        const b = d.workArea
        return p.x < b.x + b.width - 80 && p.x + p.width > b.x + 80 && p.y < b.y + b.height - 80 && p.y + p.height > b.y + 40
      })
      if (ok) return { left: p.x, top: p.y, width: p.width, height: p.height }
    }
    return defaultPageBounds()
  }
  function cornerBounds() {
    const wa = screen.getPrimaryDisplay().workArea
    const width = 480, height = 320
    return { left: wa.x + wa.width - width - 12, top: wa.y + wa.height - height - 12, width, height }
  }
  function savePageBounds(b) {
    if (!b || b.width < 640 || b.height < 480) return
    savePrefs(ud, { pageWin: { x: b.left, y: b.top, width: b.width, height: b.height } })
  }
  function workAreas() { return screen.getAllDisplays().map((d) => d.workArea) }
  function usedPageBounds(except) {
    const used = []
    for (const x of st.items) {
      if (except && x === except) continue
      if (!pageJobs.has(x.id) && x.state !== 'caching' && x.state !== 'waitcache') continue
      if (x._onScreen && x._onScreen.width) used.push(x._onScreen)
    }
    return used
  }
  // 以保存的 pageWin 为起点错开，避免多个可见窗口完全重叠，并保证仍在屏幕内。
  function staggeredPageBounds(it) {
    return staggerBounds(savedPageBounds(), usedPageBounds(it), workAreas())
  }
  function staggeredCornerBounds(it) {
    return staggerBounds(cornerBounds(), usedPageBounds(it), workAreas())
  }

  // 同时开多个可见窗口时，串行「快照 → 开窗 → 认 HWND」，避免两个任务认到同一扇窗。
  let pageOpenChain = Promise.resolve()
  function withPageOpenLock(fn) {
    let release
    const ready = new Promise((r) => { release = r })
    const wait = pageOpenChain
    pageOpenChain = wait.then(() => ready, () => ready)
    return wait.then(fn, fn).finally(() => release())
  }

  const pageJobs = new Map()   // item id → 这一次缓存任务的页面控制（显示 / 缩到任务栏 / 拦截关闭）

  const offPageBounds = bridge.onPageWindowBounds((m) => {
    for (const ctl of pageJobs.values()) if (ctl.windowId() === m.windowId) { ctl.onBounds(m); return }
  })
  const offPageClosed = bridge.onPageWindowClosed((m) => {
    for (const ctl of pageJobs.values()) if (ctl.windowId() === m.windowId) { ctl.onClosed(); return }
  })
  const minTimer = setInterval(() => { for (const ctl of pageJobs.values()) try { ctl.guardMinimize() } catch {} }, 500)


  // ② 转缓存：默认无头；用户点「显示页面」则在可见、可交互的窗口里打开（登录 / 点播放要用这个）。
  //    已经在 --headless=new 里跑着再点：先在条目上提示进度可能中断，停掉无头这边的取缓存，再打开同一地址的可见窗口继续。两边不能同时写同一份缓存。
  //    关掉可见窗口不会取消下载：拦住关闭，和「隐藏页面」、窗口缩小键一样缩到任务栏（最小化后浏览器可能会暂停静音视频）。
  async function runCache(it, initialKind) {
    let canceled = false, cur = null, opened = null, speedOn = null, cookies = '', hb = null
    let hwnd = 0, lastS = null, reopenAfterClose = false, speeding = false
    let slotKind = initialKind || null   // pump 已占好的名额；切换显示页面时从 headless 转到 visible
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const setView = (v, extra = {}) => { it.pageView = v; update(it, { pageView: v, ...extra }) }
    const headed = () => !!(opened && opened.windowId != null && !opened.tab)
    const dropSlot = () => { if (slotKind) { cacheSlots.release(slotKind); slotKind = null } }
    async function moveSlot(toKind) {
      if (slotKind === toKind) return true
      const from = slotKind
      slotKind = null
      const ok = await cacheSlots.transfer(from, toKind, () => canceled)
      slotKind = ok ? toKind : null
      return ok
    }

    const stopSpeed = () => {
      if (!speedOn || !speeding) { speeding = false; return }
      try { bridge.speed(speedOn.tabId, speedOn.frameId, speedOn.msId, false) } catch {}
      speeding = false
    }
    const startSpeed = () => {
      if (!speedOn || speeding) return
      try { bridge.speed(speedOn.tabId, speedOn.frameId, speedOn.msId, true) } catch {}
      speeding = true
    }
    const stopDump = async () => {
      if (!cur) return
      const old = cur
      cur = null
      try { old.cancel() } catch {}
      try { await old.done } catch {}
    }
    const detachHwnd = () => {
      if (!hwnd) return
      try { unwatchBrowserWindow(hwnd) } catch {}
      hwnd = 0
    }
    const closeSession = async () => {
      await stopDump()
      stopSpeed()
      speedOn = null
      detachHwnd()
      if (opened) { try { bridge.closeOpened(opened) } catch {} ; opened = null }
      if (hb) { try { hb.release() } catch {} ; hb = null }
    }

    async function attachHwnd(snap) {
      detachHwnd()
      if (!headed()) return
      try { hwnd = await waitNewBrowserWindow(snap, 2500) } catch { hwnd = 0 }
      if (hwnd) watchBrowserWindow(hwnd, () => { const c = pageJobs.get(it.id); if (c) c.hide('close') })
    }

    function applyWindow(bounds, { focus, muted, topmost, state }) {
      if (!headed()) return
      if (hwnd && isWindowAlive(hwnd)) {
        try {
          if (state !== 'minimized') restoreIfMinimized(hwnd)
          if (bounds && bounds.width && state !== 'minimized') setWindowRect(hwnd, dipToPhys(bounds), !!topmost)
        } catch {}
      }
      const patch = { focused: !!focus, muted: !!muted, tabId: rawTabId(opened) }
      if (state) patch.state = state
      else if (focus) patch.state = 'normal'
      if (bounds && bounds.width && state !== 'minimized') Object.assign(patch, bounds)
      bridge.updateWindow(opened.br, opened.windowId, patch)
    }

    function rememberOnScreen() {
      if (!hwnd || !isWindowAlive(hwnd) || isWindowMinimized(hwnd)) return
      const r = getWindowRect(hwnd)
      if (!r || r.width < 200 || r.height < 150 || r.x < -10000 || r.y < -10000) return
      const dip = physToDip(r)
      it._onScreen = { left: dip.left, top: dip.top, width: dip.width, height: dip.height }
      if (dip.width >= 640 && dip.height >= 480) savePageBounds(it._onScreen)
    }

    function resumeSpeedIfNeeded() {
      if (speedOn) startSpeed()
      else if (lastS && lastS.cache && opened) {
        speedOn = { tabId: opened.tabId, frameId: lastS.cache.frameId, msId: lastS.cache.msId }
        startSpeed()
      }
    }

    // 「隐藏页面」/ 关闭键 / 缩小键：缩到任务栏，不取消下载，也不把窗口留在桌面上。
    function hideToTaskbar() {
      if (!headed()) return
      rememberOnScreen()
      it.preferVisible = false
      if (hwnd && isWindowAlive(hwnd) && !isWindowMinimized(hwnd)) {
        try { minimizeWindow(hwnd) } catch {}
      }
      applyWindow(null, { focus: false, muted: true, state: 'minimized' })
      setView('min', { note: '页面已缩到任务栏，下载不会取消' })
      resumeSpeedIfNeeded()
    }

    function raiseFull() {
      if (!headed()) return
      const b = it._onScreen || savedPageBounds()
      stopSpeed()
      applyWindow(b, { focus: true, muted: false, topmost: false, state: 'normal' })
      it.preferVisible = true
      setView('full', { note: '已打开可见页面，可登录或点播放' })
    }

    // 用户点了任务栏图标，窗口已经被系统还原
    function onRestoredFromTaskbar() {
      if (!headed()) return
      stopSpeed()
      it.preferVisible = true
      if (opened) bridge.updateWindow(opened.br, opened.windowId, { focused: true, muted: false, tabId: rawTabId(opened) })
      setView('full', { note: '已打开可见页面，可登录或点播放' })
    }

    async function openPageWindow({ bounds, br, attach, label }) {
      if (opened) return
      if (label) update(it, { state: 'caching', note: `${label}打开视频页…`, pct: it.pct || 0 })
      const run = async () => {
        const snap = attach ? snapshotBrowserWindows() : null
        const o = await bridge.openTab(it.url, bounds, br || '')
        if (o && !o.error) opened = o
        if (canceled) return
        if (!o || o.error) throw new Error('浏览器没能打开这个视频页：' + ((o && o.error) || '未知错误'))
        if (attach) await attachHwnd(snap)
      }
      if (attach) await withPageOpenLock(run)
      else await run()
    }

    async function waitForVideo({ allowAutoSpeed, timeoutSec, loginHint }) {
      if (!opened) throw new Error('浏览器还没打开这个视频页')
      let s = null, lastKey = '', same = 0
      for (let i = 0; i < timeoutSec && !canceled; i++) {
        if (it.showSignal && hb) return s
        if (reopenAfterClose) return s
        await sleep(1000)
        const tab = bridge.tabByKey(opened.tabId)
        if (!tab) continue
        s = bridge.summarize(tab, 'video')
        lastS = s
        if (s.video && s.video.drm) throw new Error('视频有 DRM 加密，缓存也是加密的，没法保存')
        const v = s.video
        const key = s.cache ? 'ms' + s.cache.msId : v && v.src ? v.src.split('?')[0] : ''
        const dur = (s.cache && s.cache.dur) || (v && v.dur) || 0
        same = key && key === lastKey ? same + 1 : 0
        lastKey = key
        if (key && same >= 3 && (dur > 5 || i >= 25)) break
        if (allowAutoSpeed && v && !key && i >= 4) bridge.speed(opened.tabId, v.frameId, 0, true)
        if (loginHint && i === 8 && !key) update(it, { note: '请在打开的页面里登录或点播放…' })
      }
      if (canceled) return null
      if (it.showSignal && hb) return s
      if (reopenAfterClose) return s
      if (!s || (!s.cache && !(s.video && s.video.src))) throw new Error('网页里没找到在播放的视频（可能要登录，或者要点一下才播放）')
      return s
    }

    async function openVisible(label) {
      if (!bridge.connectedBrowsers().length) {
        helperHint = '要看页面需要先装上浏览器助手（窗口顶上的按钮）'
        throw new Error('要看这个页面需要先装上浏览器助手')
      }
      const b = it._onScreen || staggeredPageBounds(it)
      it._onScreen = b
      update(it, { state: 'caching', note: label || '正在打开可见页面…', pct: it.pct || 0, pageView: 'full' })
      await openPageWindow({ bounds: { ...b, focused: true, muted: false }, br: '', attach: true, label: '' })
      if (canceled) return null
      applyWindow(b, { focus: true, muted: false, topmost: false })
      setView('full')
      return await waitForVideo({ allowAutoSpeed: false, timeoutSec: 180, loginHint: true })
    }

    async function switchHeadlessToVisible() {
      setView('switching', { note: '将重新打开可见页面，当前缓存进度可能会中断…' })
      await sleep(500)
      if (canceled) return null
      await closeSession()
      it.showSignal = false
      if (cacheSlots.counts().visible >= MAX_CACHE_VISIBLE) {
        setView('switching', { note: '等待可见窗口名额（最多同时 3 个）…' })
      }
      if (!(await moveSlot('visible'))) return null
      return await openVisible('正在打开可见页面（进度可能会中断）…')
    }

    pageJobs.set(it.id, {
      show() { it.preferVisible = true; it.showSignal = true },
      hide() { hideToTaskbar() },
      raise() { raiseFull() },
      focus() {
        if (!headed()) return
        if (it.pageView === 'min') return raiseFull()
        applyWindow(it._onScreen || savedPageBounds(), { focus: true, muted: false, topmost: false, state: 'normal' })
      },
      isHeadless() { return !!hb && !headed() },
      hasWindow() { return headed() },
      view() { return it.pageView || '' },
      windowId() { return opened && !opened.tab ? opened.windowId : null },
      onBounds(m) {
        if (m.state === 'minimized') {
          if (it.pageView === 'full' || it.pageView === 'switching') {
            rememberOnScreen()
            it.preferVisible = false
            setView('min', { note: '页面已缩到任务栏，下载不会取消' })
            resumeSpeedIfNeeded()
          }
          return
        }
        if (it.pageView === 'min' && m.state && m.state !== 'minimized') {
          onRestoredFromTaskbar()
        }
        if (it.pageView !== 'full') return
        if (m.width >= 640 && m.height >= 480) {
          it._onScreen = { left: m.left, top: m.top, width: m.width, height: m.height }
          savePageBounds(it._onScreen)
        }
      },
      onClosed() {
        if (canceled || FINISHED.includes(it.state)) return
        opened = null
        detachHwnd()
        reopenAfterClose = true
        it.preferVisible = false
        if (cur) try { cur.cancel() } catch {}
        setView('', { note: '页面窗口被关掉了，正在重新打开并继续缓存（进度可能会中断）…' })
      },
      guardMinimize() {
        if (!hwnd || !isWindowAlive(hwnd) || !headed()) return
        const mini = isWindowMinimized(hwnd)
        if (mini) {
          if (it.pageView === 'full' || it.pageView === 'switching') {
            it.preferVisible = false
            setView('min', { note: '页面已缩到任务栏，下载不会取消' })
            resumeSpeedIfNeeded()
          }
        } else if (it.pageView === 'min') {
          onRestoredFromTaskbar()
        }
      },
    })

    jobs.set(it.id, { cancel() { canceled = true; cacheSlots.kick(); if (cur) cur.cancel() } })

    async function directFile(s) {
      cookies = await getCookies(it)
      const dir = it.dir || saveDir()
      const titleNow = niceTitle(it.title || (s.video && s.video.title) || s.title || '') || it.host || '网页视频'
      cur = ytdlp.download(ud, {
        url: s.video.src, mode: 'video', dir, cookies, headers: { Referer: s.url || it.url },
        name: freeName(dir, safeName(titleNow) || '网页视频', '.mp4'),
        onProgress: (p) => update(it, { pct: p.pct, speed: p.speed, eta: p.eta, note: '下载中' }),
      })
      const r = await cur.done
      cur = null
      if (reopenAfterClose) return 'reopen'
      if (canceled || r.canceled) return finishCanceled(it)
      if (!r.ok) throw new Error(r.error)
      return finishDone(it, r.file, '网页里的视频文件')
    }

    async function fillCache(s) {
      speedOn = { tabId: opened.tabId, frameId: s.cache.frameId, msId: s.cache.msId }
      if (it.pageView !== 'full') startSpeed()
      let lastCov = -1, lastAt = Date.now(), noCache = 0
      for (;;) {
        await sleep(1000)
        if (canceled) return finishCanceled(it)
        if (it.showSignal && hb) return 'switch'
        if (reopenAfterClose) return 'reopen'
        if (it.pageView === 'full') stopSpeed()
        else if (speedOn) startSpeed()
        const tab = opened && bridge.tabByKey(opened.tabId)
        if (!tab) {
          reopenAfterClose = true
          return 'reopen'
        }
        s = bridge.summarize(tab, 'video')
        lastS = s
        const k = s.cache
        if (!k) {
          if (s.video && s.video.src && !s.video.blob && ++noCache >= 3) {
            stopSpeed(); speedOn = null
            update(it, { note: '播放器换成了视频文件，直接下载…', pct: 0 })
            return await directFile(s)
          }
          if (Date.now() - lastAt > 30000) throw new Error('网页不再报缓存状态（页面崩了 / 跳走了？）')
          continue
        }
        noCache = 0
        speedOn = { tabId: opened.tabId, frameId: k.frameId, msId: k.msId }
        const pct = k.dur ? Math.min(100, k.cov / k.dur * 100) : 0
        update(it, { pct, note: it.pageView === 'full' ? `缓存中 ${fmt(k.cov)} / ${fmt(k.dur)}` : `快进缓存中 ${fmt(k.cov)} / ${fmt(k.dur)}`, speed: '', eta: '' })
        const complete = k.dur && k.cov >= k.dur - Math.max(1.5, k.dur * 0.005)
        if (k.cov > lastCov + 0.5) { lastCov = k.cov; lastAt = Date.now() }
        if (complete) break
        if (Date.now() - lastAt > 30000) {
          if (it.pageView === 'full') { lastAt = Date.now(); continue }
          if (pct >= 97) break
          throw new Error(`缓存停在 ${pct.toFixed(0)}%（网站可能限制倍速或要登录）`)
        }
      }
      stopSpeed()
      update(it, { note: '从网页取出缓存…', pct: 0 })
      cur = bridge.dump({ tabId: opened.tabId, frameId: speedOn.frameId, msId: speedOn.msId, onProgress: (g, t) => update(it, { pct: t ? g / t * 100 : 0 }) })
      speedOn = null
      const r = await cur.done
      cur = null
      if (!(r && r.ok)) {
        try { if (r && r.dir) bridge.rmDir(r.dir) } catch {}
        if (reopenAfterClose) return 'reopen'
        if (it.showSignal && hb) return 'switch'
        if (canceled || (r && r.canceled)) return finishCanceled(it)
        throw new Error('取缓存失败：' + ((r && r.error) || '未知错误'))
      }
      update(it, { note: '拼成视频文件…', pct: 100 })
      const dir = it.dir || saveDir()
      const titleNow = niceTitle(it.title || (lastS && lastS.video && lastS.video.title) || (lastS && lastS.title) || '') || it.host || '网页视频'
      const m = await muxCache({ tracks: r.tracks, mode: 'video', outBase: path.join(dir, safeName(titleNow) || '网页视频'), log })
      bridge.rmDir(r.dir)
      if (!m.ok) throw new Error(m.error)
      return finishDone(it, m.file, '网页缓存')
    }

    try {
      let s = null
      if (it.preferVisible || it.showSignal) {
        it.showSignal = false
        if (slotKind !== 'visible' && !(await moveSlot('visible'))) return finishCanceled(it)
        s = await openVisible('在浏览器窗口里')
      } else {
        try {
          if (!headless.available()) throw new Error('本机没有 Edge / Chrome')
          update(it, { state: 'caching', note: '启动后台浏览器…', pct: 0 })
          hb = await headless.ensure({ userData: ud, log })
          if (canceled) return finishCanceled(it)
          if (it.showSignal) { s = await switchHeadlessToVisible() }
          else {
            const list = await bridge.cookieList(it.url)
            if (list && list.length) { const n = await bridge.setCookies(hb.br, list); log(`无头浏览器灌入 ${n}/${list.length} 个 cookie`) }
            if (canceled) return finishCanceled(it)
            if (it.showSignal) { s = await switchHeadlessToVisible() }
            else {
              await openPageWindow({ bounds: { asTab: true }, br: hb.br, attach: false, label: '在后台浏览器里' })
              if (canceled) return finishCanceled(it)
              s = await waitForVideo({ allowAutoSpeed: true, timeoutSec: 40, loginHint: false })
              if (it.showSignal) { s = await switchHeadlessToVisible() }
            }
          }
        } catch (e) {
          if (canceled) return finishCanceled(it)
          if (/DRM/.test(e.message)) throw e
          if (it.preferVisible || it.showSignal) throw e
          log(`无头浏览器转缓存不成，改用浏览器小窗口：${e.message}`)
          if (opened) { try { bridge.closeOpened(opened) } catch {} ; opened = null }
          if (hb) { try { hb.release() } catch {} ; hb = null }
          if (!bridge.connectedBrowsers().length) throw new Error(`后台浏览器没拿到视频（${e.message}）；装上浏览器助手可以改在浏览器小窗口里试`)
          if (!(await moveSlot('visible'))) return finishCanceled(it)
          const b = staggeredCornerBounds(it)
          await openPageWindow({
            bounds: { ...b, focused: false, muted: true }, br: '', attach: true,
            label: '后台浏览器没拿到视频，改在浏览器小窗口里',
          })
          if (canceled) return finishCanceled(it)
          s = await waitForVideo({ allowAutoSpeed: true, timeoutSec: 40, loginHint: false })
        }
      }

      for (;;) {
        if (canceled) return finishCanceled(it)
        if (it.showSignal && (hb || (opened && opened.tab))) {
          s = await switchHeadlessToVisible()
        }
        if (reopenAfterClose) {
          await stopDump()
          stopSpeed()
          speedOn = null
          detachHwnd()
          opened = null
          if (hb) { try { hb.release() } catch {} ; hb = null }
          reopenAfterClose = false
          const b = it._onScreen || staggeredPageBounds(it)
          update(it, { note: '页面窗口被关掉了，正在重新打开并继续缓存（进度可能会中断）…', pct: 0, pageView: 'min' })
          await openPageWindow({ bounds: { ...b, focused: false, muted: true }, br: '', attach: true, label: '' })
          if (canceled) return finishCanceled(it)
          hideToTaskbar()
          s = await waitForVideo({ allowAutoSpeed: true, timeoutSec: 40, loginHint: false })
        }
        if (canceled) return finishCanceled(it)
        if (!s) throw new Error('网页里没找到在播放的视频（可能要登录，或者要点一下才播放）')

        const title = niceTitle(it.title || (s.video && s.video.title) || s.title || '') || it.host || '网页视频'
        update(it, { title })

        let result
        if (!s.cache && s.video && s.video.src) {
          update(it, { note: '页面放的是视频文件，直接下载…' })
          result = await directFile(s)
        } else if (s.cache) {
          result = await fillCache(s)
        } else {
          throw new Error('网页里没找到在播放的视频（可能要登录，或者要点一下才播放）')
        }
        if (result === 'switch' || result === 'reopen') { s = lastS; continue }
        return result
      }
    } catch (e) {
      if (canceled) return finishCanceled(it)
      log(`缓存下载失败 ${it.url}: ${e.message}`)
      if (needHelper(e.message) && !bridge.connectedBrowsers().length) helperHint = '这个视频可能要登录才能看：装上浏览器助手，后台下载就能带上你浏览器里的登录信息'
      update(it, { state: 'failed', error: e.message, note: '', pageView: '' })
    } finally {
      pageJobs.delete(it.id)
      it.pageView = ''
      it.showSignal = false
      try { await closeSession() } catch {}
      dropSlot()
      rmFile(cookies)
      jobs.delete(it.id)
    }
  }

  const fmt = (s) => { s = Math.round(s || 0); const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, '0')}` }

  function finishDone(it, file, how) {
    update(it, { state: 'done', file, pct: 100, note: how, speed: '', eta: '', error: '' })
    log(`下载完成（${how}）${file}`)
    if (win.isDestroyed() || !shown) {
      showToast({ display: screen.getPrimaryDisplay(), title: '视频下载好了', body: path.basename(file), onClick: () => shell.showItemInFolder(file), ms: 10000,
        actions: [{ id: 'open', label: '打开文件夹', onClick: () => shell.showItemInFolder(file) }] })
    }
  }
  function finishCanceled(it) { update(it, { state: 'canceled', note: '', speed: '', eta: '' }) }

  async function chooseDir() {
    const r = await dialog.showOpenDialog(win, { title: '视频保存到', defaultPath: saveDir(), properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled || !r.filePaths[0]) return
    st.saveDir = path.resolve(r.filePaths[0]) === path.resolve(desktop) ? '' : r.filePaths[0]
    savePrefs(ud, { saveDir: st.saveDir })
    push(true)
  }

  const find = (id) => st.items.find((x) => x.id === id)
  const inst = {
    wcId,
    action(a) {
      const it = a.id ? find(a.id) : null
      switch (a.type) {
        case 'add': { const n = addUrls(a.text); if (!n && !win.isDestroyed()) win.webContents.send('vd-toast', '没认出视频地址（要以 http:// 或 https:// 开头）'); break }
        case 'show-page': {
          if (!it) break
          if (!['waitcache', 'caching'].includes(it.state) && !['full', 'min', 'switching'].includes(it.pageView)) break
          const pj = pageJobs.get(it.id)
          if (pj && pj.hasWindow()) { if (pj.view() === 'full') pj.focus(); else pj.raise(); break }
          if (!bridge.connectedBrowsers().length) {
            helperHint = '要看页面需要先装上浏览器助手（窗口顶上的按钮）'
            it.preferVisible = false
            update(it, { pageView: '' })
            if (!win.isDestroyed()) win.webContents.send('vd-toast', '要显示页面，需要先装上浏览器助手')
            break
          }
          it.preferVisible = true
          if (pj && pj.isHeadless()) {
            update(it, { pageView: 'switching', note: '将重新打开可见页面，当前缓存进度可能会中断…' })
            pj.show()
            break
          }
          if (it.state === 'waitcache') update(it, { pageView: 'full', note: '将在可见页面里打开（不走后台无头）…' })
          else update(it, { pageView: 'full' })
          if (pj) pj.show()
          pump()
          break
        }
        case 'hide-page': {
          if (!it) break
          it.preferVisible = false
          const pj = pageJobs.get(it.id)
          if (pj && pj.hasWindow()) pj.hide()
          else if (it.state === 'waitcache') update(it, { pageView: '', note: /将在可见页面|等待可见窗口名额/.test(it.note || '') ? '排队转缓存下载…' : it.note })
          else update(it, { pageView: it.pageView === 'full' || it.pageView === 'switching' ? '' : it.pageView })
          if (!pj || !pj.hasWindow()) pump()
          break
        }
        case 'cancel': if (it) { const j = jobs.get(it.id); if (j) j.cancel(); else if (['queued', 'waitcache'].includes(it.state)) { finishCanceled(it); pump() } } break
        case 'retry': if (it && ['failed', 'canceled'].includes(it.state)) { update(it, { state: 'queued', error: '', note: '排队中', pct: 0, route: '', dir: saveDir() }); pump() } break
        case 'remove': if (it && !jobs.has(it.id)) { st.items = st.items.filter((x) => x !== it); push(true) } break
        case 'clear-done': st.items = st.items.filter((x) => jobs.has(x.id) || !FINISHED.includes(x.state)); helperHint = ''; push(true); break
        case 'open-file': if (it && it.file) shell.openPath(it.file); break
        case 'open-folder': if (it && it.file) shell.showItemInFolder(it.file); else shell.openPath(saveDir()); break
        case 'choose-dir': chooseDir(); break
        case 'desktop-dir': st.saveDir = ''; savePrefs(ud, { saveDir: '' }); push(true); break
        case 'quality': st.quality = +a.value || 0; savePrefs(ud, { quality: st.quality }); push(true); break
        case 'install': startInstall(a.value || 'Edge'); break
        case 'install-cancel': if (install) { install.kill(); install = null; installError = ''; push(true) } break
        case 'close': inst.hide(); break
        case 'bounds': setSize(a.w, a.h); break
        case 'drag': drag(!!a.value); break
        case 'passthrough': if (!win.isDestroyed()) win.setIgnoreMouseEvents(!!a.value, { forward: true }); break
      }
    },
    show() { shown = true; reveal() },
    // ✕ / 点卡片关：藏起来 + 清掉已完成 / 失败 / 取消的记录（正在下的留着，下完后台弹提示）
    hide() {
      shown = false
      drag(false)
      if (!win.isDestroyed()) { win.setIgnoreMouseEvents(false); win.hide() }
      st.items = st.items.filter((x) => jobs.has(x.id) || !FINISHED.includes(x.state))
      helperHint = ''
      push(true)
      onClosed && onClosed()
    },
    visible() { return shown && !win.isDestroyed() },
    dispose() {
      for (const j of jobs.values()) try { j.cancel() } catch {}
      headless.stop()
      if (install) install.kill()
      try { offPageBounds() } catch {}
      try { offPageClosed() } catch {}
      unwatchAllBrowserWindows()
      clearInterval(loginTimer); clearInterval(bgTimer); clearInterval(dragTimer); clearInterval(minTimer)
      screen.removeListener('display-metrics-changed', onDisplay); screen.removeListener('display-added', onDisplay); screen.removeListener('display-removed', onDisplay)
      if (!win.isDestroyed()) win.destroy()
      current = null
    },
  }
  win.on('close', (e) => { if (current === inst) { e.preventDefault(); inst.hide() } })   // ✕ = 藏起来，下载照常
  current = inst
  return inst
}

module.exports = { openDownloader, pickUrls }
