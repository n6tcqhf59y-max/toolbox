// 视频获取 / 音频获取共用的屏幕小部件（玻璃小卡片，置顶、不抢焦点、可拖动、排除出截屏）。
// 开着时跟踪用户正在看的浏览器页面（browser.js），换了页面就自动用 yt-dlp 解析一遍：
//   找到 → 选清晰度（视频）/ 格式（音频）→ 下载到保存位置，进度条 + 取消；
//   找不到 / 下载失败 → 读页面缓存：浏览器助手扩展（browser-ext/，经 ext-bridge.js 连本机）截住网页播放器喂给
//     <video> 的数据，「保存缓存」取回来用 mse-mux.js 拼成文件；没缓存全的「获取完整缓存」= 静音 16 倍速播一遍、补全后自动保存。
//     yt-dlp 下不了时默认自动开始（3 秒倒计时可取消，开关记在 prefs.autoCache）。
//     按当前页面所在的浏览器（Edge / Chrome …）分别判断助手装没装、连没连（ext-bridge.browserState）。
//     页面直接放的是视频文件（<video src=xx.mp4>）就带上页面的 cookie / 来源页直接下。
//   最后的退路才是「录制」：视频 = 框出画面边播边录（带电脑声音，录屏同一套 recorder）；音频 = 录电脑正在播放的声音成 mp3。
// 保存位置默认桌面，可改成指定文件夹；位置、清晰度、格式、窗口坐标按 mode 记在 userData/media-grab.json。
//
// openWidget({ mode: 'video' | 'audio', ctx, onClosed }) → { close() }

const fs = require('fs')
const path = require('path')
const { BrowserWindow, ipcMain, screen, shell, dialog, app, clipboard } = require('electron')
const { spawn } = require('child_process')
const { watchBrowser, refreshCurrent } = require('./browser')
const ytdlp = require('./ytdlp')
const { startAudioRecording } = require('./audio-rec')
const bridge = require('./ext-bridge')
const { muxCache } = require('./mse-mux')
const { excludeFromCapture } = require('../win32')
const { grabDisplay } = require('../grab')
const { openPicker } = require('../picker')
const { startRecording } = require('../recorder')
const { stamp, sleep } = require('../util')

const W = 360
const widgets = new Map() // webContents.id -> instance

let wired = false
function wire() {
  if (wired) return
  wired = true
  ipcMain.on('mg-action', (e, a) => { const w = widgets.get(e.sender.id); if (w) w.action(a || {}) })
}

// ---- 设置 ----
function prefsFile(userData) { return path.join(userData, 'media-grab.json') }
function loadPrefs(userData, mode) {
  try { return JSON.parse(fs.readFileSync(prefsFile(userData), 'utf8'))[mode] || {} } catch { return {} }
}
function savePrefs(userData, mode, patch) {
  let all = {}
  try { all = JSON.parse(fs.readFileSync(prefsFile(userData), 'utf8')) } catch {}
  all[mode] = { ...(all[mode] || {}), ...patch }
  try { fs.writeFileSync(prefsFile(userData), JSON.stringify(all, null, 2)) } catch {}
}

// 「加载解压缩的扩展」在哪个页面（按 browser.js 的浏览器名）
const EXT_PAGES = {
  Edge: ['msedge.exe', 'edge://extensions/'], Chrome: ['chrome.exe', 'chrome://extensions/'], Brave: ['brave.exe', 'brave://extensions/'],
  Opera: ['opera.exe', 'opera://extensions/'], Vivaldi: ['vivaldi.exe', 'vivaldi://extensions/'],
}
const mb = (n) => (n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0) + ' MB'

const isWebUrl = (u) => /^https?:\/\//i.test(u || '')
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return '' } }
const { niceTitle, safeName } = require('./names')

function openWidget({ mode, ctx, onClosed }) {
  wire()
  const userData = ctx.userData
  const log = ctx.log
  const prefs = loadPrefs(userData, mode)
  bridge.start({ userData, log })
  const desktop = app.getPath('desktop')

  // ---- 窗口 ----
  const cur = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  let x, y
  const saved = prefs.pos
  if (saved && screen.getAllDisplays().some((d) => {
    const b = d.workArea
    return saved.x >= b.x - W / 2 && saved.x <= b.x + b.width - W / 2 && saved.y >= b.y - 10 && saved.y <= b.y + b.height - 60
  })) { x = saved.x; y = saved.y }
  else { const wa = cur.workArea; x = wa.x + wa.width - W - 24; y = wa.y + (mode === 'audio' ? 330 : 90) }
  let H = 190
  const win = new BrowserWindow({
    x, y, width: W, height: H, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, 'widget-preload.js'), contextIsolation: true, backgroundThrottling: false },
  })
  win.setAlwaysOnTop(true, 'floating')
  win.loadFile(path.join(__dirname, 'widget.html'), { query: { mode } })
  const show = () => {
    if (win.isDestroyed()) return
    win.showInactive()
    excludeFromCapture(win)   // 录制兜底时别把小部件录进去；隐藏再显示后 Windows 会重置，每次 show 都要设
  }
  win.once('ready-to-show', show)

  // ---- 状态 ----
  const st = {
    mode, phase: 'nopage', page: null, info: null, error: '', raw: '',
    quality: prefs.quality || 0, audioFormat: prefs.audioFormat || 'mp3',
    progress: null, setupPct: null, file: '', recSecs: 0, cache: null, extDir: '',
    autoCache: prefs.autoCache !== false, countdown: 0, fill: null,
    saveDir: prefs.saveDir && fs.existsSync(prefs.saveDir) ? prefs.saveDir : '',
  }
  const saveDir = () => st.saveDir || desktop
  function push() {
    if (win.isDestroyed()) return
    const p = st.page
    win.webContents.send('mg-state', {
      ...st,
      page: p ? { title: p.title, browser: p.browser, url: p.url || '', host: hostOf(p.url), pending: !!p.pending } : null,
      fileName: st.file ? path.basename(st.file) : '',
      saveDirLabel: st.saveDir ? path.basename(st.saveDir) || st.saveDir : '桌面',
      saveDirFull: saveDir(),
    })
  }
  win.webContents.on('did-finish-load', push)

  const busy = () => ['downloading', 'picking', 'recording', 'saving', 'dumping', 'muxing'].includes(st.phase)
  // 倍速补缓存中、装助手中（会切到扩展页）：换页面 / 重新解析都先别打断
  const locked = () => busy() || ['filling', 'ext-installing', 'ext-setup'].includes(st.phase)
  let job = null          // 正在下载：{ cancel }
  let probeJob = null     // 正在解析：{ cancel }
  let rec = null          // 正在录：{ stop }
  let recTimer = null
  const cache = new Map() // url -> { info } | { error, unsupported }

  // ---- 解析当前页面 ----
  let probeTimer = null
  function scheduleProbe(force = false) {
    clearTimeout(probeTimer)
    if (probeJob) { probeJob.cancel(); probeJob = null }
    const p = st.page
    if (!p) { st.phase = 'nopage'; push(); return }
    if (p.pending && !p.url) { st.phase = 'probing'; push(); return }
    if (!isWebUrl(p.url)) { st.phase = 'notweb'; st.info = null; push(); return }
    const url = p.url
    const hit = !force && cache.get(url)
    if (hit) { applyProbe(hit); return }
    st.phase = 'probing'; st.info = null; st.error = ''
    push()
    // 页面刚切过来时标题 / 地址常还在变，稍等一下再解析，免得白跑
    probeTimer = setTimeout(() => runProbe(url), force ? 0 : 700)
  }
  function applyProbe(r) {
    if (r.info) {
      st.info = r.info; st.error = ''
      st.phase = r.info.isLive ? 'live' : (mode === 'video' && !r.info.hasVideo ? 'notfound' : 'found')
      if (st.phase === 'notfound') st.error = '这个页面只有声音，没有视频画面'
    } else { st.info = null; st.error = r.error; st.raw = r.raw || ''; st.phase = 'notfound' }
    push()
  }
  async function runProbe(url) {
    // 第一次用要先下 yt-dlp
    if (!fs.existsSync(ytdlp.exePath(userData))) {
      st.phase = 'setup'; st.setupPct = 0; push()
      try { await ytdlp.ensure(userData, (pct) => { st.setupPct = pct; push() }) }
      catch (e) {
        log('下载 yt-dlp 失败: ' + e.message)
        st.phase = 'notfound'; st.error = '下载组件 yt-dlp 失败：' + e.message; push(); return
      }
      st.setupPct = null
      if (!st.page || st.page.url !== url) return
      st.phase = 'probing'; push()
    }
    const me = ytdlp.probe(userData, url)
    probeJob = me
    try {
      const info = await me.done
      if (probeJob !== me) return
      probeJob = null
      log(`解析成功 ${url} → ${info.extractor} 「${info.title}」 ${info.heights.join('/')}`)
      cache.set(url, { info })
    } catch (e) {
      if (e.canceled || probeJob !== me) return
      probeJob = null
      log(`解析失败 ${url}: ${e.raw || e.message}`)
      // 403 / 网络这类：多半是普通网页被生成器解析时拒了，对用户来说就是"没找到"
      const what = mode === 'video' ? '视频' : '音频'
      cache.set(url, { error: e.unsupported ? e.message.replace('能直接下载的视频', '能直接下载的' + what) : `这个页面没找到能直接下载的${what}（${e.message}）`, raw: e.raw })
    }
    if (st.page && st.page.url === url && !busy()) applyProbe(cache.get(url))
  }

  const unwatch = watchBrowser((page) => {
    const prev = st.page
    st.page = page
    if (locked()) { push(); return }   // 正在下载 / 录制 / 补缓存：只更新页面显示，不打断
    if (prev && page && prev.url === page.url && prev.hwnd === page.hwnd && !page.pending) { push(); return }
    if (st.phase === 'done' && prev && page && prev.url === page.url) { push(); return }
    if (page && page.pending && prev && prev.url && page.url === prev.url) { push(); return }  // 标题变了，地址还在读
    scheduleProbe()
  })

  // ---- 页面缓存（浏览器助手）：每秒看一眼当前页面对上的标签页缓存了多少 ----
  function cacheInfo() {
    const p = st.page
    if (!p || !isWebUrl(p.url)) return null
    if (/firefox/i.test(p.browser)) return { ext: 'firefox' }
    const b = bridge.state()
    const tab = bridge.lookup(p)
    if (!tab) {
      // 按当前浏览器判断：这个浏览器的助手连着（页面还没报信 → 刷新）/ 装了没连上 / 没装
      const bs = bridge.browserState(p.browser)
      return { ext: bs === 'connected' ? 'nopage' : bs === 'installed' ? 'offline' : 'none', browser: p.browser }
    }
    return { ext: 'ok', browser: p.browser, ...bridge.summarize(tab, mode) }
  }
  const covPct = (k) => (k && k.dur ? Math.min(100, k.cov / k.dur * 100) : 0)
  const complete = (k) => !!(k && k.dur && k.cov >= k.dur - Math.max(1.5, k.dur * 0.005))
  let lastCache = ''
  const cacheTimer = setInterval(() => {
    st.cache = cacheInfo()
    const br = (st.installFor && st.installFor.browser) || (st.page && st.page.browser)
    if (['ext-setup', 'ext-installing'].includes(st.phase) && bridge.browserState(br) === 'connected') afterInstall()
    else if (st.phase === 'ext-installing' && !installProc && Date.now() - st.installAt > 30000) {
      st.phase = 'ext-setup'
      st.extError = '点完了但助手一直没连上，到扩展页看看它是不是开着、有没有报错：'
    }
    returnToVideo()
    if (st.phase === 'filling') fillTick()
    else maybeAuto()
    const k = JSON.stringify(st.cache) + st.phase + st.countdown
    if (k !== lastCache) { lastCache = k; push() }
  }, 1000)

  // ---- 自动获取缓存：直接下载不了 → 倒数 3 秒 → 补全缓存 → 自动保存 ----
  const autoTried = new Set()   // 每个页面只自动来一次（取消 / 做完后不再重复）
  function canFill(c) {
    if (!c || c.ext !== 'ok') return false
    const v = c.video, k = c.cache
    if (v && v.drm) return false
    if (k && !k.noinit) return !!(k.dur || (v && v.dur))     // 直播没有总时长，补不全
    if (v && v.src) return true                              // 页面直接放的文件：直接下
    return !!v && !c.late && !(k && k.noinit)                // 还没播：倍速时会自动播起来
  }
  function maybeAuto() {
    if (!st.autoCache || !['notfound', 'failed', 'autowait'].includes(st.phase)) return
    const url = st.page && st.page.url
    if (st.phase === 'autowait') {
      if (!canFill(st.cache)) { st.phase = st.autoBack; st.countdown = 0; return }
      if (--st.countdown <= 0) { st.countdown = 0; startFill() }
      return
    }
    if (!url || autoTried.has(url) || !canFill(st.cache)) return
    autoTried.add(url)
    st.autoBack = st.phase
    st.phase = 'autowait'
    st.countdown = 3
    log('直接下载不了，3 秒后自动获取页面缓存 ' + url)
  }

  function startFill() {
    const c = st.cache
    if (busy() || !canFill(c)) return
    const k = c.cache
    autoTried.add(st.page && st.page.url)
    if (!(k && !k.noinit) && c.video && c.video.src) return directDownload()
    if (complete(k)) return saveCache()
    const frameId = k ? k.frameId : c.video.frameId
    st.fill = { tabId: c.tabId, frameId, msId: k ? k.msId : 0, t0: Date.now(), lastCov: k ? k.cov : 0, lastAt: Date.now() }
    bridge.speed(c.tabId, frameId, st.fill.msId, true)
    st.phase = 'filling'
    st.error = ''
    log(`补全页面缓存 ${c.tabId} 已有 ${k ? k.cov.toFixed(0) + 's / ' + (k.dur || 0).toFixed(0) + 's' : '0'}`)
    push()
  }
  function stopFill() {
    const f = st.fill
    if (f) bridge.speed(f.tabId, f.frameId, f.msId, false)
    st.fill = null
  }
  // 每秒看一眼：补全了 → 自动保存；倍速自己停了 / 25 秒没进展 → 停下，让用户决定存不存已有部分
  function fillTick() {
    const f = st.fill, c = st.cache, k = c && c.cache
    if (!f || !c || c.ext !== 'ok') {
      if (Date.now() - (f ? f.t0 : 0) > 8000) { stopFill(); st.phase = 'cache'; st.error = '页面不见了（刷新 / 关掉了？）' }
      return
    }
    if (k && !f.msId) f.msId = k.msId   // 一开始还没播，播起来以后认准这个播放器
    if (complete(k)) { stopFill(); log('缓存补全，自动保存'); saveCache(); return }
    if (k && k.cov > f.lastCov + 0.5) { f.lastCov = k.cov; f.lastAt = Date.now() }
    const started = Date.now() - f.t0 > 4000
    if (started && k && !k.speed || Date.now() - f.lastAt > 25000) {
      stopFill()
      const pct = covPct(k)
      if (pct >= 97) { log(`缓存补到 ${pct.toFixed(1)}%，差一点点，直接保存`); saveCache(); return }
      st.phase = 'cache'
      st.error = `快进缓存停住了（已缓存 ${pct.toFixed(0)}%，网站可能限制倍速或要登录），可以先保存已缓存的部分`
      log('补缓存停住 ' + pct.toFixed(1) + '%')
    }
  }

  // ---- 安装浏览器助手 ----
  // 浏览器不允许程序悄悄装扩展，只认用户在扩展页点「加载解压缩的扩展」。所以 ext-install.ps1 用 UI Automation 替用户点：
  // 开发人员模式 → 加载解压缩的扩展 → 选文件夹窗口填路径。点不成就退回手动步骤（ext-setup）。
  // 扩展页由脚本从浏览器自己的界面打开（新建标签页 → 地址栏填地址 → 回车；Edge 不认外部程序传进来的 edge:// 地址），
  // 开不成（报 manual）才把地址复制好让用户粘贴回车，脚本等扩展页出现再接手。
  // 装好连上后（cacheTimer 里 afterInstall）让扩展切回原来的视频页并刷新，接着照常走自动取缓存。
  let installProc = null
  const STEP = { opening: '正在打开扩展页…', page: '已打开扩展页，正在打开「开发人员模式」…', devmode: '正在点「加载解压缩的扩展」…', dialog: '正在选助手所在的文件夹…' }
  function installExt(manual = false) {
    if (installProc) return
    const browser = (st.page && st.page.browser) || (st.installFor && st.installFor.browser)
    const pg = EXT_PAGES[browser]
    st.extDir = bridge.state().dir
    st.extUrl = pg ? pg[1] : 'chrome://extensions/'
    if (!['ext-setup', 'ext-installing'].includes(st.phase)) {
      st.extBack = st.phase
      st.installFor = st.page ? { url: st.page.url, title: st.page.title, browser } : null
    }
    st.installAt = Date.now()
    st.extError = ''
    if (!pg || manual) {
      // 手动：第 3 步要在选文件夹窗口粘贴路径，剪贴板放路径；360 / QQ 这类不认识的浏览器也走这里
      clipboard.writeText(st.extDir)
      st.phase = 'ext-setup'
      push()
      return
    }
    st.phase = 'ext-installing'
    st.extWaitPage = false
    st.extStep = '正在打开扩展页…'
    push()
    log(`自动安装浏览器助手到 ${browser}：${st.extDir}`)
    const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ext-install.ps1')], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, TBX_EXE: pg[0], TBX_DIR: st.extDir, TBX_URL: st.extUrl },
    })
    installProc = ps
    const killer = setTimeout(() => { try { ps.kill() } catch {} }, 120000)   // 脚本自己最多等 90 秒扩展页
    let buf = '', result = null
    ps.stdout.setEncoding('utf8')
    ps.stdout.on('data', (d) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        let m = null
        try { m = JSON.parse(line) } catch { continue }
        if (m.step === 'manual') {   // 没能自动打开扩展页：退回让用户粘贴地址
          clipboard.writeText(st.extUrl)
          st.extWaitPage = true
          st.extStep = '等你打开扩展页…'
          if (st.phase === 'ext-installing') push()
        } else if (m.step) { st.extWaitPage = false; st.extStep = STEP[m.step] || st.extStep; if (st.phase === 'ext-installing') push() } else result = m
      }
    })
    ps.on('error', () => {})
    ps.on('exit', () => {
      clearTimeout(killer)
      installProc = null
      if (win.isDestroyed() || st.phase !== 'ext-installing') return
      if (result && result.ok) { st.extStep = '装好了，等助手连上…'; st.installAt = Date.now(); log('自动安装浏览器助手：已点完'); push(); return }
      log('自动安装浏览器助手失败：' + (result ? result.error : '脚本没回话'))
      st.phase = 'ext-setup'
      st.extError = `自动安装没成功（${(result && result.error) || '超时'}），按下面的步骤手动装一下：`
      clipboard.writeText(st.extDir)
      push()
    })
  }
  function afterInstall() {
    log('浏览器助手已连上')
    st.phase = st.extBack || 'notfound'
    if (st.page && !isWebUrl(st.page.url)) st.phase = 'notweb'   // 还停在扩展页：等切回视频页时重新解析
    if (st.installFor) st.installFor.until = Date.now() + 10000
  }
  // 连上后找到原来那个视频页（后台标签页有视频才会报信），让扩展切过去并刷新
  function returnToVideo() {
    const f = st.installFor
    if (!f || !f.until) return
    if (Date.now() > f.until) { st.installFor = null; return }
    const tab = bridge.lookup(f)
    if (!tab) return
    st.installFor = null
    log('切回视频页并刷新 ' + tab.tabId)
    bridge.focusReload(tab.tabId)
  }

  async function saveCache() {
    const c = st.cache
    if (busy() || !c || !c.cache) return
    const { tabId } = c, { frameId, msId } = c.cache
    if (c.cache.speed) bridge.speed(tabId, frameId, msId, false)
    const back = ['filling', 'autowait'].includes(st.phase) ? 'cache' : st.phase
    const title = niceTitle((st.info && st.info.title) || (c.video && c.video.title) || c.title || (st.page && st.page.title) || '')
    st.phase = 'dumping'; st.progress = { pct: 0, got: 0, total: 0 }; st.error = ''; st.jobTitle = title
    push()
    log(`取页面缓存 tab=${tabId} frame=${frameId} ms=${msId} ${mb(c.cache.bytes)}`)
    let lastPush = 0
    const me = bridge.dump({
      tabId, frameId, msId,
      onProgress: (got, total) => {
        st.progress = { pct: total ? Math.min(100, got / total * 100) : 0, got, total }
        const now = Date.now()
        if (now - lastPush > 150) { lastPush = now; push() }
      },
    })
    job = me
    const r = await me.done
    if (job !== me) return
    job = null
    if (win.isDestroyed()) { if (r.dir) bridge.rmDir(r.dir); return }
    if (r.canceled) { st.phase = back; st.progress = null; push(); return }
    if (!r.ok) { st.phase = 'failed'; st.error = '取缓存失败：' + r.error; st.progress = null; push(); return }
    st.phase = 'muxing'; push()
    const m = await muxCache({
      tracks: r.tracks, mode, audioFormat: st.audioFormat, log,
      outBase: path.join(saveDir(), safeName(title) || (mode === 'video' ? '网页视频' : '网页音频')),
    })
    bridge.rmDir(r.dir)
    if (win.isDestroyed()) return
    st.progress = null
    if (m.ok) { st.phase = 'done'; st.file = m.file; log('缓存已保存 ' + m.file) }
    else { st.phase = 'failed'; st.error = m.error; log('缓存保存失败: ' + m.error) }
    push()
  }

  // 页面直接放的是文件（<video src="xx.mp4">）：带上它的 cookie 和来源页交给 yt-dlp
  async function directDownload() {
    const c = st.cache, v = c && c.video
    if (busy() || !v || !v.src) return
    const cookie = await bridge.cookies(c.tabId, v.frameId, v.src)
    startDownload({
      url: v.src, headers: { Referer: c.url, Cookie: cookie },
      name: safeName(niceTitle((st.info && st.info.title) || v.title || c.title || '')) || (mode === 'video' ? '网页视频' : '网页音频'),
    })
  }

  // ---- 下载 ----
  function startDownload(direct = null) {
    if (busy() || !st.page || (!st.info && !direct)) return
    const url = direct ? direct.url : st.page.url
    const back = st.phase
    st.phase = 'downloading'; st.progress = { pct: 0, speed: '', eta: '', part: '' }; st.error = ''
    st.jobTitle = direct ? direct.name : st.info.title || st.page.title
    push()
    log(`下载 ${mode} ${url} 清晰度=${st.quality || '最高'} 格式=${st.audioFormat} → ${saveDir()}`)
    let lastPush = 0
    const me = ytdlp.download(userData, {
      url, mode, height: direct ? 0 : st.quality, audioFormat: st.audioFormat, dir: saveDir(),
      headers: direct ? direct.headers : {}, name: direct ? direct.name : '',
      onProgress: (p) => {
        st.progress = p
        const now = Date.now()
        if (now - lastPush > 150 || p.pct >= 100) { lastPush = now; push() }
      },
    })
    job = me
    me.done.then((r) => {
      if (job !== me) return
      job = null
      if (r.canceled) { st.phase = back; st.progress = null; push(); return }
      if (r.ok) { st.phase = 'done'; st.file = r.file; log('下载完成 ' + r.file) }
      else { st.phase = 'failed'; st.error = r.error; st.raw = r.raw || ''; log('下载失败: ' + (r.raw || r.error)) }
      st.progress = null
      push()
    })
  }

  // ---- 录制兜底 ----
  function recName(ext) {
    const t = safeName((st.info && st.info.title) || (st.page && st.page.title) || '')
    return path.join(saveDir(), `${t ? t + '_' : ''}录制_${stamp()}.${ext}`)
  }
  function startTicker() {
    const t0 = Date.now()
    st.recSecs = 0
    clearInterval(recTimer)
    recTimer = setInterval(() => { st.recSecs = Math.floor((Date.now() - t0) / 1000); push() }, 500)
  }
  async function recordVideo() {
    const back = st.phase
    st.phase = 'picking'; push()
    win.hide()
    let res = null, display
    try {
      const g = await grabDisplay()
      display = g.display
      res = await openPicker({
        display, image: g.image, enterAll: true,
        hint: '框出网页里的视频画面（边播边录，带电脑声音）· 回车录整块屏 · Esc 取消',
        buttons: [{ id: 'rec', label: '开始录制', icon: 'rec', primary: true }],
      })
    } catch (e) { log('录制框选出错: ' + e.message) }
    if (win.isDestroyed()) return
    if (!res) { st.phase = back; show(); push(); return }
    res.close()
    await sleep(150)
    const out = recName('mp4')
    const big = res.phys.width * res.phys.height > 1920 * 1080
    try {
      rec = await startRecording({
        display, rect: res.rect, fps: 30, audio: true, outFile: out,
        preset: big ? 'superfast' : 'veryfast', crf: 23, label: '录制视频', log,
      })
    } catch (e) {
      st.phase = 'failed'; st.error = '录制没能开始：' + e.message; show(); push(); return
    }
    st.phase = 'recording'; st.jobTitle = path.basename(out)
    show(); startTicker(); push()
    const r = await rec.done
    rec = null
    clearInterval(recTimer)
    if (win.isDestroyed()) return
    if (r.ok) { st.phase = 'done'; st.file = r.file } else { st.phase = 'failed'; st.error = '录制失败：' + r.error }
    push()
  }
  async function recordAudio() {
    const out = recName('mp3')
    st.phase = 'saving'; push()
    try {
      rec = await startAudioRecording({
        outFile: out, log,
        onLevel: (v) => { if (!win.isDestroyed()) win.webContents.send('mg-level', v) },
      })
    } catch (e) { st.phase = 'failed'; st.error = e.message; push(); return }
    st.phase = 'recording'; st.jobTitle = path.basename(out)
    startTicker(); push()
    const r = await rec.done
    rec = null
    clearInterval(recTimer)
    if (win.isDestroyed()) return
    if (r.ok) { st.phase = 'done'; st.file = r.file } else { st.phase = 'failed'; st.error = '录音失败：' + r.error }
    push()
  }

  // ---- 保存位置 ----
  async function chooseDir() {
    const r = await dialog.showOpenDialog({
      title: mode === 'video' ? '视频保存到' : '音频保存到',
      defaultPath: saveDir(), properties: ['openDirectory', 'createDirectory'],
    })
    if (r.canceled || !r.filePaths[0]) return
    st.saveDir = path.resolve(r.filePaths[0]) === path.resolve(desktop) ? '' : r.filePaths[0]
    savePrefs(userData, mode, { saveDir: st.saveDir })
    push()
  }

  // ---- 拖动 ----
  let dragTimer = null
  function drag(on) {
    clearInterval(dragTimer)
    if (win.isDestroyed()) return
    if (!on) {
      const b = win.getBounds()
      savePrefs(userData, mode, { pos: { x: b.x, y: b.y } })
      return
    }
    const c0 = screen.getCursorScreenPoint(), b0 = win.getBounds()
    dragTimer = setInterval(() => {
      if (win.isDestroyed()) return clearInterval(dragTimer)
      const c = screen.getCursorScreenPoint()
      win.setBounds({ x: b0.x + c.x - c0.x, y: b0.y + c.y - c0.y, width: W, height: H })
    }, 8)
  }

  const inst = {
    action(a) {
      switch (a.type) {
        case 'download': startDownload(); break
        case 'use-cache': if (!locked()) { st.phase = 'cache'; st.error = ''; push() } break
        case 'install-ext': installExt(); break
        case 'install-manual':
          if (installProc) try { installProc.kill() } catch {}
          installProc = null
          installExt(true)
          break
        case 'copy-url': clipboard.writeText(st.extUrl || 'edge://extensions/'); break
        case 'copy-dir': clipboard.writeText(st.extDir || bridge.state().dir); break
        case 'open-ext-dir': shell.openPath(bridge.state().dir); break
        case 'ext-back':
          if (!['ext-setup', 'ext-installing'].includes(st.phase)) break
          if (installProc) try { installProc.kill() } catch {}
          st.phase = st.extBack || 'notfound'
          push()
          break
        case 'save-cache': saveCache(); break
        case 'direct-dl': directDownload(); break
        case 'speed': {
          const c = st.cache
          if (c && c.cache) bridge.speed(c.tabId, c.cache.frameId, c.cache.msId, !c.cache.speed)
          break
        }
        case 'cancel':
          if (job) job.cancel()
          else if (st.phase === 'filling') { stopFill(); st.phase = 'cache'; push() }
          else if (st.phase === 'autowait') { st.phase = 'cache'; st.countdown = 0; push() }
          break
        case 'fill': if (!busy()) startFill(); break
        case 'auto-toggle':
          st.autoCache = !st.autoCache
          savePrefs(userData, mode, { autoCache: st.autoCache })
          push()
          break
        case 'quality': st.quality = +a.value || 0; savePrefs(userData, mode, { quality: st.quality }); push(); break
        case 'audio-format': st.audioFormat = a.value === 'm4a' ? 'm4a' : 'mp3'; savePrefs(userData, mode, { audioFormat: st.audioFormat }); push(); break
        case 'record':
          if (locked()) break
          if (st.phase === 'autowait') st.countdown = 0
          if (mode === 'video') recordVideo(); else recordAudio()
          break
        case 'stop': if (rec) rec.stop(); break
        case 'retry':
          if (locked()) break
          st.file = ''
          refreshCurrent().then(() => scheduleProbe(true))
          break
        case 'back': if (!busy()) { st.file = ''; scheduleProbe() } break
        case 'open-file': if (st.file) shell.openPath(st.file); break
        case 'open-folder': if (st.file) shell.showItemInFolder(st.file); else shell.openPath(saveDir()); break
        case 'dir-desktop': st.saveDir = ''; savePrefs(userData, mode, { saveDir: '' }); push(); break
        case 'dir-choose': chooseDir(); break
        case 'size': {
          const h = Math.max(120, Math.min(600, Math.round(+a.value || 0)))
          if (h !== H && !win.isDestroyed()) { H = h; const b = win.getBounds(); win.setBounds({ x: b.x, y: b.y, width: W, height: H }) }
          break
        }
        case 'drag': drag(!!a.value); break
        case 'close': close(); break
      }
    },
    close,
  }
  const wcId = win.webContents.id
  widgets.set(wcId, inst)

  let closed = false
  function close() {
    if (closed) return
    closed = true
    clearTimeout(probeTimer); clearInterval(recTimer); clearInterval(dragTimer); clearInterval(cacheTimer)
    stopFill()   // 关掉小部件 = 不补了，视频恢复原速 / 原音量
    unwatch()
    if (probeJob) probeJob.cancel()
    if (job) job.cancel()          // 关掉小部件 = 放弃正在下的
    if (rec) rec.stop()            // 录制中：停下并照常存好
    widgets.delete(wcId)
    if (!win.isDestroyed()) {
      win.webContents.send('mg-leave')
      setTimeout(() => { if (!win.isDestroyed()) win.destroy() }, 200)
    }
    try { onClosed && onClosed() } catch {}
  }
  win.on('closed', () => { if (!closed) close() })
  return inst
}

module.exports = { openWidget }
