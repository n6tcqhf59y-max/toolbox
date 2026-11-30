// 工具箱 ↔ 浏览器助手扩展（browser-ext/）的本机通道。
// 扩展在网页里截住播放器喂给 <video> 的视频数据（= 页面的视频缓存），这里收下来交给 mse-mux.js 拼成文件。
//
// - 扩展源文件复制到 userData/browser-ext（用户在 edge://extensions「加载解压缩的扩展」选的就是这个目录），
//   config.js 写入随机口令 + 端口；以后工具箱更新了扩展代码，版本号对不上时下发 reload，扩展自己从磁盘重载。
// - HTTP 只听 127.0.0.1:17391（占用就 17392/17393），每个请求都要带 x-tbx 口令；网页脚本带不了这个头（要预检，这里不答）。
// - 扩展每秒报一次各 frame 的状态（地址、标题、缓存了多少、<video> 信息），回话里捎带下发命令。
//
// start({ userData, log }) → Promise<bool>
// lookup(page) → tab | null          page = browser.js 报的 { url, title }；tab 里汇总了缓存 / 直链信息（summarize）
// dump({ tabId, frameId, msId, onProgress }) → { done: Promise<{ ok, dir, tracks[], error? }>, cancel() }
// cookies(tabId, frameId, url) → Promise<string>
// speed(tabId, frameId, msId, on)
// state() → { running, everSeen, recent, dir }
// 视频下载器用的浏览器级命令（随这个浏览器任意一个页面的下一次报信下发）：
//   connectedBrowsers() → ['Edge', …]（5 秒内报过信的，最近的在前）
//   cookieList(url) → Promise<[{ domain, hostOnly, path, secure, exp, name, value }] | null>
//   openTab(url, bounds, br?) → Promise<{ tabId: '浏览器|编号', windowId, br, tab } | { error }>；bounds 带 asTab: true = 开标签页不开窗口，focused / muted / 宽高位置给可见窗口用；closeOpened(o) 关掉
//   updateWindow(br, windowId, { left, top, width, height, focused, muted, tabId })
//   onPageWindowBounds(fn) / onPageWindowClosed(fn)  扩展报可见窗口移动或被关掉（自己 close-window 的不会报）
//   tabByKey(tabId) → tab（给 summarize 用）
// 无头浏览器（headless.js 起的，装的是 userData/browser-ext-headless，报名带 -headless 后缀）：
//   connectedBrowsers() 不算它们，connectedBrowsers({ headless: true }) 只给它们；setCookies(br, list) 把 cookie 灌进去（cookies-set）；
//   GET /blank 是一张空白页，无头浏览器起来先开它，content.js 注进去报信、助手才算连上。
// browserState(name) → 'connected' | 'installed' | 'missing'   name = browser.js 的浏览器名（Edge / Chrome …）
//   connected = 5 秒内这个浏览器的助手报过信；installed = 浏览器配置里装了这个目录的扩展（可能被停用 / 页面没刷新）
// 标签页编号各浏览器各自从 1 数，所以内部 tabId 一律是 '浏览器|编号'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { cleanTitle } = require('./browser')

const PORTS = [17391, 17392, 17393]
const SRC = path.join(__dirname, 'browser-ext')

let userDataDir = '', log = () => {}, token = '', extVersion = ''
let server = null, starting = null, lastSeen = 0, reloadAsked = 0
const brSeen = new Map()   // 浏览器名 → 最近一次报信时间
const tabs = new Map()   // tabId → { tabId, url, title, visible, seen, frames: Map(frameId → { frameId, url, media, seen }) }
const cmdQ = new Map()   // 'tabId:frameId' → [cmd]
const jobs = new Map()   // job → 正在取的缓存 / cookie

const extDir = () => path.join(userDataDir, 'browser-ext')
const headlessExtDir = () => path.join(userDataDir, 'browser-ext-headless')
const seenMark = () => path.join(extDir(), '.connected')
const isHeadless = (br) => /-headless$/.test(br || '')

// 把扩展复制到 userData（只写有变化的文件，口令沿用旧的）：browser-ext 给用户的浏览器装，browser-ext-headless 给无头浏览器（config 多一个 headless: true）
function installFiles() {
  try { token = /token: '([0-9a-f]{32})'/.exec(fs.readFileSync(path.join(extDir(), 'config.js'), 'utf8'))[1] } catch {}
  if (!token) token = crypto.randomBytes(16).toString('hex')
  for (const [dest, headless] of [[extDir(), false], [headlessExtDir(), true]]) {
    fs.mkdirSync(dest, { recursive: true })
    const write = (name, data) => {
      let old = null
      try { old = fs.readFileSync(path.join(dest, name)) } catch {}
      if (!old || !old.equals(data)) fs.writeFileSync(path.join(dest, name), data)
    }
    for (const f of fs.readdirSync(SRC)) if (f !== 'config.js') write(f, fs.readFileSync(path.join(SRC, f)))
    write('config.js', Buffer.from(`// 工具箱生成，别改：口令要和工具箱对上\nself.TBX = { token: '${token}', ports: ${JSON.stringify(PORTS)}${headless ? ', headless: true' : ''} }\n`))
  }
  extVersion = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8')).version
}

function start({ userData, log: l }) {
  if (l) log = l
  if (starting) return starting
  userDataDir = userData
  try { installFiles() } catch (e) { log('复制浏览器助手失败: ' + e.message) }
  starting = (async () => {
    for (const p of PORTS) {
      const s = await new Promise((r) => {
        const srv = http.createServer(handle)
        srv.once('error', () => r(null))
        srv.listen(p, '127.0.0.1', () => r(srv))
      })
      if (s) { server = s; log('浏览器助手通道 127.0.0.1:' + p); return true }
    }
    log('浏览器助手通道：端口 ' + PORTS.join('/') + ' 都被占了')
    return false
  })()
  return starting
}

function handle(req, res) {
  const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj || {})) }
  const u = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'GET' && u.pathname === '/blank') {   // 无头浏览器的起始页（content.js 注进去报信）
    req.resume(); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><title>工具箱</title>')
  }
  if (req.method !== 'POST' || req.headers['x-tbx'] !== token || !token) { req.resume(); return reply(403, { error: 'forbidden' }) }
  const bufs = []
  let size = 0
  req.on('data', (d) => { size += d.length; if (size > 80 * 1024 * 1024) req.destroy(); else bufs.push(d) })
  req.on('end', () => {
    const body = Buffer.concat(bufs)
    try {
      switch (u.pathname) {
        case '/status': return reply(200, onStatus(JSON.parse(body)))
        case '/chunk': return reply(200, onChunk(u.searchParams.get('job'), +u.searchParams.get('t'), body))
        case '/meta': case '/done': case '/cookies': case '/cookielist': case '/opened': case '/cookieset':
          return reply(200, onJobMsg(u.pathname.slice(1), JSON.parse(body)))
        case '/winbounds': case '/winclosed':
          return reply(200, onWinEvent(u.pathname.slice(1), JSON.parse(body)))
      }
      reply(404)
    } catch (e) { reply(500, { error: e.message }) }
  })
}

function onStatus(s) {
  const now = Date.now()
  const br = s.br || 'Chromium'
  if (!brSeen.has(br) && !isHeadless(br)) {
    const all = new Set([...seenBrowsers(), br])
    try { fs.writeFileSync(seenMark(), JSON.stringify({ browsers: [...all] })) } catch {}
  }
  brSeen.set(br, now)
  if (!isHeadless(br)) lastSeen = now   // 无头浏览器不算"用户装了助手"
  s.tabId = br + '|' + s.tabId
  if (s.v && s.v !== extVersion && now - reloadAsked > 30000) {
    reloadAsked = now
    log(`浏览器助手版本 ${s.v} ≠ ${extVersion}，让它重新加载`)
    return { cmds: [{ cmd: 'reload' }] }
  }
  let tab = tabs.get(s.tabId)
  if (!tab) { tab = { tabId: s.tabId, br, url: '', title: '', visible: false, seen: 0, frames: new Map() }; tabs.set(s.tabId, tab) }
  if (s.top) { tab.url = s.url; tab.title = s.title; tab.visible = s.visible }
  tab.seen = now
  tab.frames.set(s.frameId, { frameId: s.frameId, url: s.url, media: s.media, seen: now })
  for (const [k, f] of tab.frames) if (now - f.seen > 5000) tab.frames.delete(k)
  for (const [k, t] of tabs) if (now - t.seen > 60000) tabs.delete(k)
  const key = s.tabId + ':' + s.frameId
  const cmds = (cmdQ.get(key) || []).concat(cmdQ.get(br + ':*') || [])   // 浏览器级命令 sendCmd(br, '*')
  cmdQ.delete(key)
  cmdQ.delete(br + ':*')
  return { cmds }
}
function sendCmd(tabId, frameId, c) {
  const k = tabId + ':' + frameId
  if (!cmdQ.has(k)) cmdQ.set(k, [])
  cmdQ.get(k).push(c)
}

function onChunk(job, t, body) {
  const j = jobs.get(job)
  const tr = j && j.tracks && j.tracks.get(t)
  if (!tr) return { ok: false }   // 取消了 / 不认识：扩展那边会停下
  const buf = Buffer.from(body.toString('latin1'), 'base64')
  fs.appendFileSync(tr.file, buf)
  tr.got += buf.length
  j.got += buf.length
  j.touch()
  j.onProgress(j.got, j.total)
  return { ok: true }
}
function onJobMsg(kind, m) {
  const j = jobs.get(m.job)
  if (!j) return { ok: false }
  j.touch()
  if (kind === 'cookies') { j.finish(m.cookie || ''); return { ok: true } }
  if (kind === 'cookielist') { j.finish(Array.isArray(m.list) ? m.list : []); return { ok: true } }
  if (kind === 'cookieset') { j.finish(m.n || 0); return { ok: true } }
  if (kind === 'opened') {
    j.finish(m.error || m.tabId == null ? { error: m.error || '没打开' } : { tabId: j.br + '|' + m.tabId, windowId: m.windowId, br: j.br, tab: !!m.tab })
    return { ok: true }
  }
  if (kind === 'meta') {
    j.tracks = new Map()
    j.total = 0
    for (const tr of m.tracks || []) {
      const file = path.join(j.dir, `t${tr.t}.bin`)
      j.tracks.set(tr.t, { ...tr, file, got: 0 })
      j.total += tr.bytes + 16 * tr.n
      fs.writeFileSync(file, Buffer.alloc(0))
    }
    j.onProgress(0, j.total)
    return { ok: true }
  }
  if (m.error) j.finish({ ok: false, error: m.error })
  else j.finish({ ok: true, dir: j.dir, tracks: [...(j.tracks || new Map()).values()] })
  return { ok: true }
}

function newJob(timeoutMs, onTimeout) {
  const id = crypto.randomBytes(6).toString('hex')
  let resolve, timer
  const done = new Promise((r) => { resolve = r })
  const j = {
    id, got: 0, total: 0, tracks: null, onProgress: () => {},
    touch() { clearTimeout(timer); timer = setTimeout(() => j.finish(onTimeout()), timeoutMs) },
    finish(v) { if (!jobs.has(id)) return; jobs.delete(id); clearTimeout(timer); resolve(v) },
  }
  jobs.set(id, j)
  j.touch()
  return { j, done }
}

// ---- 给小部件用 ----
function dump({ tabId, frameId, msId, onProgress }) {
  const { j, done } = newJob(25000, () => ({ ok: false, error: '浏览器没回应（页面关了 / 刷新了？）' }))
  j.dir = path.join(userDataDir, 'media-cache', j.id)
  fs.mkdirSync(j.dir, { recursive: true })
  if (onProgress) j.onProgress = onProgress
  sendCmd(tabId, frameId, { cmd: 'dump', job: j.id, ms: msId })
  return {
    done: done.then((r) => { if (!r.ok) rmDir(j.dir); return r }),
    cancel() { j.finish({ ok: false, canceled: true }) },
  }
}
function cookies(tabId, frameId, url) {
  const { j, done } = newJob(6000, () => '')
  sendCmd(tabId, frameId, { cmd: 'cookies', job: j.id, url })
  return done
}
function connectedBrowsers({ headless = false } = {}) {
  const now = Date.now()
  return [...brSeen.entries()].filter(([b, t]) => now - t < 5000 && isHeadless(b) === headless).sort((a, b) => b[1] - a[1]).map(([b]) => b)
}
function setCookies(br, list) {
  const { j, done } = newJob(15000, () => 0)
  sendCmd(br, '*', { cmd: 'cookies-set', job: j.id, list })
  return done
}
function port() { try { return server.address().port } catch { return 0 } }
// 网站的主域名（cookie 按它取，子域名的一起带上）：www.bilibili.com → bilibili.com，a.b.com.cn → b.com.cn
function baseDomain(host) {
  const p = String(host || '').toLowerCase().split('.').filter(Boolean)
  if (p.length <= 2) return p.join('.')
  const sld = p[p.length - 2]
  return (/^(com|net|org|gov|edu|co|ac)$/.test(sld) && p[p.length - 1].length === 2 ? p.slice(-3) : p.slice(-2)).join('.')
}
function cookieList(url) {
  const br = connectedBrowsers()[0]
  if (!br) return Promise.resolve(null)
  let host = ''
  try { host = new URL(url).hostname } catch { return Promise.resolve(null) }
  const { j, done } = newJob(5000, () => null)
  sendCmd(br, '*', { cmd: 'cookies-all', job: j.id, domain: baseDomain(host) })
  return done
}
function openTab(url, bounds = {}, br = '') {
  if (!br) br = connectedBrowsers()[0]
  if (!br) return Promise.resolve({ error: '没连上浏览器助手' })
  const { j, done } = newJob(12000, () => ({ error: '浏览器没回应' }))
  j.br = br
  sendCmd(br, '*', { cmd: 'open-tab', job: j.id, url, ...bounds })
  return done
}
const winListeners = { bounds: new Set(), closed: new Set() }
function onWinEvent(kind, m) {
  const set = kind === 'winbounds' ? winListeners.bounds : winListeners.closed
  for (const fn of set) try { fn(m) } catch {}
  return { ok: true }
}
function onPageWindowBounds(fn) { winListeners.bounds.add(fn); return () => winListeners.bounds.delete(fn) }
function onPageWindowClosed(fn) { winListeners.closed.add(fn); return () => winListeners.closed.delete(fn) }
function updateWindow(br, windowId, opts = {}) {
  if (!br || windowId == null) return
  sendCmd(br, '*', { cmd: 'update-window', windowId, ...opts })
}

function closeWindow(br, windowId) { if (br && windowId != null) sendCmd(br, '*', { cmd: 'close-window', windowId }) }
// 关 openTab 开出来的东西：开的是标签页（asTab）就只关那个标签页，不然关整个小窗口
function closeOpened(o) { if (!o || !o.br) return; if (o.tab) sendCmd(o.br, '*', { cmd: 'close-tab', tabId: +String(o.tabId).split('|')[1] }); else closeWindow(o.br, o.windowId) }
function tabByKey(key) { return tabs.get(key) || null }
function speed(tabId, frameId, msId, on) { sendCmd(tabId, frameId, { cmd: 'speed', ms: msId, on: !!on }) }
function focusReload(tabId) { sendCmd(tabId, 0, { cmd: 'focus-reload' }) }
function rmDir(d) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }

const normU = (u) => {
  try { const x = new URL(u); return (x.host.replace(/^www\./, '') + decodeURI(x.pathname).replace(/\/+$/, '') + x.search).toLowerCase() } catch { return '' }
}
// 小部件看到的页面（前台浏览器窗口的标题 + 地址栏）对上扩展报的哪个标签页
function lookup(page) {
  if (!page) return null
  const now = Date.now()
  const nu = normU(page.url), ti = cleanTitle(page.title)
  const sameBr = BRANDS.includes(page.browser) ? page.browser : null   // 360 / QQ 这类报的是 Chrome/Chromium，不按浏览器筛
  let best = null, bs = 0
  for (const t of tabs.values()) {
    if (now - t.seen > 5000 || (sameBr && t.br !== sameBr)) continue
    let sc = 0
    if (nu && normU(t.url) === nu) sc += 2
    if (ti && t.title && cleanTitle(t.title) === ti) sc += 1.5
    if (t.visible) sc += 0.3
    if (sc >= 1.5 && sc > bs) { bs = sc; best = t }
  }
  return best
}

// 一个标签页里所有 frame 的情况并成一份：缓存挑数据最多的那个播放器（广告是另一个 MediaSource，通常小得多）
function summarize(tab, mode) {
  let best = null, video = null, late = false
  for (const f of tab.frames.values()) {
    const m = f.media
    if (!m) continue
    if (m.late) late = true
    if (m.video) {
      const v = m.video, area = (v.w || 1) * (v.h || 1) * (v.paused ? 1 : 4)
      if (!video || area > video.area) video = { ...v, area, frameId: f.frameId }
    }
    for (const ms of m.ms || []) {
      const want = mode === 'audio' ? ['audio', 'av'] : ['video', 'av']
      const tr = ms.tracks.filter((t) => want.includes(t.kind)).sort((a, b) => b.bytes - a.bytes)[0]
      if (!tr) continue
      const bytes = ms.tracks.reduce((s, t) => s + t.bytes, 0)
      // 显示的缓存量取画面、声音里少的那个（视频模式两条都要全才算全）
      const cov = mode === 'audio' ? tr.cov : Math.min(...ms.tracks.map((t) => t.cov))
      // 挑正在看的那个播放器（挂在主视频上的），其次挂在页面上的，最后才按数据量
      const score = (ms.main ? 4e12 : 0) + (ms.attached ? 1e12 : 0) + tr.bytes
      if (!best || score > best.score) best = { frameId: f.frameId, ms, tr, cov, bytes, score, speed: m.speed, full: m.full }
    }
  }
  // 正在看的视频直接放的是文件（<video src="https://…mp4">）：别的播放器的缓存（信息流里预加载的下一个视频）不算，走直接下载
  if (video && video.src && best && !best.ms.main) best = null
  return {
    tabId: tab.tabId, url: tab.url, title: tab.title, late,
    cache: best ? {
      frameId: best.frameId, msId: best.ms.id, dur: best.ms.dur, cov: best.cov, bytes: best.bytes,
      kinds: best.ms.tracks.map((t) => t.kind), noinit: best.tr.noinit, speed: !!best.speed, full: !!best.full,
    } : null,
    video: video ? { src: video.src, blob: video.blob, title: video.title || '', drm: video.drm, dur: video.dur, w: video.w, h: video.h, paused: video.paused, tag: video.tag, frameId: video.frameId } : null,
  }
}

const BRANDS = ['Edge', 'Chrome', 'Brave', 'Opera']
function seenBrowsers() {
  try { return JSON.parse(fs.readFileSync(seenMark(), 'utf8')).browsers || [] } catch { return [] }
}
function everSeen() { return !!lastSeen || fs.existsSync(seenMark()) }

// 浏览器的「用户数据」目录：各个配置（Default、Profile 1…）的 Preferences / Secure Preferences 里记着加载过的解压扩展的路径
const LOCAL = process.env.LOCALAPPDATA || ''
const USER_DATA = {
  Edge: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data'),
  Chrome: path.join(LOCAL, 'Google', 'Chrome', 'User Data'),
  Brave: path.join(LOCAL, 'BraveSoftware', 'Brave-Browser', 'User Data'),
}
const installCache = new Map()   // 浏览器名 → { at, v }
function installedIn(browser) {
  const root = USER_DATA[browser]
  if (!root) return false
  const c = installCache.get(browser)
  if (c && Date.now() - c.at < 8000) return c.v
  const needle = JSON.stringify(extDir()).slice(1, -1).toLowerCase()   // JSON 里的路径反斜杠是转义过的
  let v = false
  try {
    for (const d of fs.readdirSync(root)) {
      if (d !== 'Default' && !/^Profile \d+$/.test(d)) continue
      for (const f of ['Secure Preferences', 'Preferences']) {
        try { if (fs.readFileSync(path.join(root, d, f), 'utf8').toLowerCase().includes(needle)) { v = true; break } } catch {}
      }
      if (v) break
    }
  } catch {}
  installCache.set(browser, { at: Date.now(), v })
  return v
}
function browserState(browser) {
  const t = brSeen.get(browser)
  if (t && Date.now() - t < 5000) return 'connected'
  if (!BRANDS.includes(browser)) return lastSeen && Date.now() - lastSeen < 5000 ? 'connected' : everSeen() ? 'installed' : 'missing'
  return installedIn(browser) || seenBrowsers().includes(browser) ? 'installed' : 'missing'
}
function state() { return { running: !!server, everSeen: everSeen(), recent: Date.now() - lastSeen < 5000, dir: extDir(), headlessDir: headlessExtDir() } }

module.exports = { start, lookup, summarize, dump, cookies, speed, focusReload, state, browserState, rmDir,
  connectedBrowsers, cookieList, openTab, closeWindow, closeOpened, tabByKey, baseDomain, setCookies, port, isHeadless,
  updateWindow, onPageWindowBounds, onPageWindowClosed }
