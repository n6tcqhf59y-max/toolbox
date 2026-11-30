// 扩展后台：把各 frame 的 content.js 长连接收到的东西 POST 给本机工具箱（127.0.0.1，config.js 里的端口 + 口令），
// 工具箱的回话里带下发命令（dump / speed / cookies / reload）。工具箱没开时请求直接被拒，3 秒内不再找端口。
importScripts('config.js')   // self.TBX = { token, ports }，工具箱复制扩展时写入

const VERSION = chrome.runtime.getManifest().version
// 报给工具箱是哪个浏览器（它按"你在用的浏览器装没装助手"决定提示什么）
// 工具箱自己起的无头浏览器里装的是 browser-ext-headless 那份（config.js 带 headless: true），报名时加 -headless 后缀，
// 工具箱按这个把它和用户平时用的浏览器分开（标签页编号两边会撞）
const BRAND = (() => {
  const b = ((navigator.userAgentData && navigator.userAgentData.brands) || []).map((x) => x.brand).join(' ')
  const n = /Edge/i.test(b) ? 'Edge' : /Opera/i.test(b) ? 'Opera' : /Brave/i.test(b) ? 'Brave' : /Chrome/i.test(b) ? 'Chrome' : 'Chromium'
  return n + (TBX.headless ? '-headless' : '')
})()
let base = null, nextScan = 0
const owned = new Map()   // windowId → { tabId }  工具箱开出来的可见窗口（关的时候要通知工具箱，自己关的先从这里删掉）

async function post(path, body) {
  const opts = {
    method: 'POST',
    headers: { 'x-tbx': TBX.token, 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }
  if (base) {
    try { const r = await fetch(base + path, opts); if (r.ok) return await r.json(); base = null } catch { base = null }
  }
  if (Date.now() < nextScan) return null
  for (const p of TBX.ports) {
    const b = 'http://127.0.0.1:' + p
    try { const r = await fetch(b + path, opts); if (r.ok) { base = b; return await r.json() } } catch {}
  }
  nextScan = Date.now() + 3000
  return null
}

async function handleCmd(port, c) {
  if (c.cmd === 'reload') { chrome.runtime.reload(); return }
  // ---- 浏览器级命令（视频下载器用，不针对某个页面）----
  // 开一个不抢焦点的小窗口打开视频页（后台标签页里的静音视频会被浏览器暂停，所以要单独一个看得见的窗口）
  if (c.cmd === 'open-tab') {
    try {
      if (c.asTab) {   // 无头浏览器里：开成当前窗口的一个标签页（无头模式 windows.create 带位置尺寸会报"不在屏幕内"）
        const t = await chrome.tabs.create({ url: c.url, active: true })
        chrome.tabs.update(t.id, { muted: true }).catch(() => {})
        post('/opened', { job: c.job, tabId: t.id, windowId: t.windowId, tab: true })
        return
      }
      const w = await chrome.windows.create({
        url: c.url, focused: !!c.focused, type: 'normal', state: 'normal',
        width: c.width || 520, height: c.height || 380, left: c.left, top: c.top,
      })
      const t = w.tabs && w.tabs[0]
      if (t) chrome.tabs.update(t.id, { muted: c.muted === false ? false : true }).catch(() => {})
      if (w && w.id != null) owned.set(w.id, { tabId: t ? t.id : null })
      post('/opened', { job: c.job, tabId: t ? t.id : null, windowId: w.id })
    } catch (e) { post('/opened', { job: c.job, error: String(e && e.message || e) }) }
    return
  }
  if (c.cmd === 'close-window') {
    if (c.windowId != null) owned.delete(c.windowId)
    chrome.windows.remove(c.windowId).catch(() => {})
    return
  }
  if (c.cmd === 'close-tab') {
    chrome.tabs.remove(c.tabId).catch(() => {})
    return
  }
  if (c.cmd === 'update-window') {
    try {
      const patch = {}
      if (c.state) patch.state = c.state
      if (c.focused != null) patch.focused = !!c.focused
      if (c.width) { patch.width = +c.width; patch.height = +c.height; patch.left = +c.left; patch.top = +c.top }
      if (Object.keys(patch).length) await chrome.windows.update(c.windowId, patch)
      const rec = owned.get(c.windowId)
      const tabId = c.tabId != null ? c.tabId : (rec && rec.tabId)
      if (tabId != null && c.muted != null) chrome.tabs.update(tabId, { muted: !!c.muted }).catch(() => {})
    } catch {}
    return
  }
  // 某个网站的全部登录 cookie（含 HttpOnly），工具箱写成 cookies.txt 给 yt-dlp：外部程序读不了浏览器加密的 cookie 库
  if (c.cmd === 'cookies-all') {
    let list = []
    try { list = await chrome.cookies.getAll({ domain: c.domain }) } catch {}
    post('/cookielist', {
      job: c.job,
      list: list.map((x) => ({ domain: x.domain, hostOnly: x.hostOnly, path: x.path, secure: x.secure, httpOnly: x.httpOnly, exp: x.expirationDate ? Math.floor(x.expirationDate) : 0, name: x.name, value: x.value })),
    })
    return
  }
  // 把一批 cookie 写进这个浏览器（无头浏览器用：把用户平时浏览器里的登录信息灌进来）
  if (c.cmd === 'cookies-set') {
    let n = 0
    for (const x of c.list || []) {
      const host = String(x.domain || '').replace(/^\./, '')
      const o = { url: (x.secure ? 'https://' : 'http://') + host + (x.path || '/'), name: x.name, value: x.value, path: x.path || '/', secure: !!x.secure, httpOnly: !!x.httpOnly }
      if (!x.hostOnly) o.domain = x.domain
      if (x.exp) o.expirationDate = x.exp
      try { await chrome.cookies.set(o); n++ } catch {}
    }
    post('/cookieset', { job: c.job, n })
    return
  }
  // 刚装好助手：切回用户原来看的视频页并刷新（之前加载的那部分缓存截不到，刷新后从头截）
  if (c.cmd === 'focus-reload') {
    const t = port.sender.tab
    try { await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true }) } catch {}
    try { await chrome.tabs.reload(t.id) } catch {}
    return
  }
  if (c.cmd === 'cookies') {
    let cookie = ''
    try { cookie = (await chrome.cookies.getAll({ url: c.url })).map((x) => x.name + '=' + x.value).join('; ') } catch {}
    post('/cookies', { job: c.job, cookie })
    return
  }
  try { port.postMessage({ k: 'cmd', c }) } catch {}
}

// 每秒给每个页面发一次 tick，页面靠它报状态 / 推进倍速（网页会清掉自己页面里的定时器，碰不到这里的）
const ports = new Set()
setInterval(() => { for (const p of ports) try { p.postMessage({ k: 'tick' }) } catch {} }, 1000)

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'tbx' || !port.sender || !port.sender.tab) return
  ports.add(port)
  port.onDisconnect.addListener(() => ports.delete(port))
  const tabId = port.sender.tab.id, frameId = port.sender.frameId || 0
  port.onMessage.addListener(async (m) => {
    if (m.k === 'status') {
      const r = await post('/status', { ...m.s, tabId, frameId, v: VERSION, br: BRAND })
      if (r && r.cmds) for (const c of r.cmds) handleCmd(port, c)
    } else if (m.k === 'chunk') {
      const r = await post(`/chunk?job=${encodeURIComponent(m.job)}&t=${m.t}`, m.b64)
      try { port.postMessage({ k: 'ack', seq: m.seq, ok: !!(r && r.ok) }) } catch {}
    } else if (m.k === 'meta' || m.k === 'done') {
      await post('/' + m.k, m)
    }
  })
})

// 装上 / 重新加载时，给已经打开的网页补上脚本（不然要刷新页面才有）。补上的钩子只能截到这之后的缓存。
chrome.runtime.onInstalled.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })
  for (const t of tabs) {
    const target = { tabId: t.id, allFrames: true }
    chrome.scripting.executeScript({ target, files: ['hook.js'], world: 'MAIN', injectImmediately: true }).catch(() => {})
    chrome.scripting.executeScript({ target, files: ['content.js'] }).catch(() => {})
  }
})

// 工具箱开出来的可见窗口：记下位置（主进程只在「完整显示」时写入偏好），关掉时通知主进程（自己关的已从 owned 删掉）
chrome.windows.onBoundsChanged.addListener((w) => {
  if (!w || !owned.has(w.id)) return
  post('/winbounds', { windowId: w.id, left: w.left, top: w.top, width: w.width, height: w.height, state: w.state })
})
chrome.windows.onRemoved.addListener((id) => {
  if (!owned.has(id)) return
  const rec = owned.get(id)
  owned.delete(id)
  post('/winclosed', { windowId: id, tabId: rec && rec.tabId })
})

