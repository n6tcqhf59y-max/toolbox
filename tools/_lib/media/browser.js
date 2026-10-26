// 跟踪"用户正在看的浏览器标签页"：每 700ms 看一眼前台窗口，是浏览器就记下（窗口句柄、标题、哪个浏览器），
// 标题变了（换标签页 / 页内跳转）再用 UI Automation 读地址栏（browser-url.ps1 常驻进程，一次约 0.1~0.8 秒）。
// 前台切到别的程序（包括点小部件本身）时保留最后一个浏览器页面，不清空。
//
// watchBrowser(cb) → unwatch()：cb({ hwnd, title, browser, url } | null)，页面变了才回调。多个小部件共用一个轮询。
// readUrl(hwnd) → Promise<string|null>：现读一次地址栏（点"获取"时用，防止缓存过期）。

const path = require('path')
const { spawn } = require('child_process')
const { foregroundWindow, windowInfo } = require('../win32')

const BROWSERS = {
  'chrome.exe': 'Chrome', 'msedge.exe': 'Edge', 'firefox.exe': 'Firefox', 'brave.exe': 'Brave',
  'opera.exe': 'Opera', 'vivaldi.exe': 'Vivaldi', 'arc.exe': 'Arc', 'whale.exe': 'Whale',
  '360se.exe': '360 浏览器', '360chrome.exe': '360 浏览器', '360chromex.exe': '360 浏览器',
  'qqbrowser.exe': 'QQ 浏览器', 'sogouexplorer.exe': '搜狗浏览器', '2345explorer.exe': '2345 浏览器',
  'liebao.exe': '猎豹浏览器', 'cent.exe': 'Cent', 'yandex.exe': 'Yandex',
}

// "视频标题_哔哩哔哩 - 用户配置 1 - Microsoft​ Edge" → "视频标题_哔哩哔哩"（Edge 标题里有零宽空格）
function cleanTitle(t) {
  const parts = String(t || '').replace(/[​‌‍]/g, '').split(/ [-—] /)
  while (parts.length > 1 && /(Microsoft ?Edge|Google Chrome|Mozilla Firefox|Firefox|Brave|Opera|Vivaldi|浏览器|用户配置|Profile|个人|InPrivate|无痕|Incognito)/i.test(parts[parts.length - 1])) parts.pop()
  return parts.join(' - ').trim()
}

// 地址栏的值常不带 https://（Chrome/Edge 不聚焦时会藏掉协议）
function normUrl(v) {
  v = String(v || '').trim()
  if (!v || /\s/.test(v) && !/^[a-z]+:\/\//i.test(v)) return null      // 地址栏里是搜索词 / 正在输入
  if (/^(edge|chrome|about|file|view-source|brave|opera|vivaldi|moz-extension|chrome-extension|extension):/i.test(v)) return v
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v
  return v
}

// ---- 地址栏读取进程 ----
let worker = null, buf = '', queue = []
function ensureWorker() {
  if (worker && !worker.killed && worker.exitCode === null) return worker
  buf = ''
  worker = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'browser-url.ps1')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  worker.stdout.setEncoding('utf8')
  worker.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line) continue
      const job = queue.shift()
      if (!job) continue
      clearTimeout(job.timer)
      try { const r = JSON.parse(line); job.resolve(r.ok ? normUrl(r.url) : null) } catch { job.resolve(null) }
    }
  })
  worker.on('exit', () => { for (const j of queue.splice(0)) { clearTimeout(j.timer); j.resolve(null) } worker = null })
  worker.on('error', () => {})
  return worker
}
function readUrl(hwnd) {
  return new Promise((resolve) => {
    const w = ensureWorker()
    const job = { resolve, timer: null }
    // 第一次要加载 UIA 程序集，给宽一点；超时就杀掉重起（UIA 偶尔会卡死在某个窗口上）
    job.timer = setTimeout(() => {
      const k = queue.indexOf(job)
      if (k >= 0) queue.splice(k, 1)
      try { w.kill() } catch {}
      resolve(null)
    }, 6000)
    queue.push(job)
    try { w.stdin.write(String(hwnd) + '\n') } catch { clearTimeout(job.timer); queue.splice(queue.indexOf(job), 1); resolve(null) }
  })
}
function stopWorker() { if (worker) { try { worker.stdin.end(); worker.kill() } catch {} worker = null } }

// ---- 前台轮询 ----
const subs = new Set()
let timer = null, cur = null, seq = 0
function emit() { for (const cb of subs) try { cb(cur) } catch {} }

function tick() {
  const fg = foregroundWindow()
  if (fg && BROWSERS[fg.exe] && fg.title) {
    const title = cleanTitle(fg.title)
    if (!cur || cur.hwnd !== fg.hwnd || cur.rawTitle !== fg.title) {
      const me = ++seq
      const next = { hwnd: fg.hwnd, rawTitle: fg.title, title, browser: BROWSERS[fg.exe], url: cur && cur.hwnd === fg.hwnd ? cur.url : null, pending: true }
      cur = next
      emit()
      readUrl(fg.hwnd).then((url) => {
        if (me !== seq) return
        cur = { ...next, url, pending: false }
        emit()
      })
    }
  } else if (cur && !windowInfo(cur.hwnd)) {
    cur = null; seq++   // 最后看的那个浏览器窗口关掉了
    emit()
  }
}

function watchBrowser(cb) {
  subs.add(cb)
  if (!timer) { timer = setInterval(tick, 700); tick() }
  else setImmediate(() => cb(cur))
  return () => {
    subs.delete(cb)
    if (!subs.size) { clearInterval(timer); timer = null; cur = null; seq++; stopWorker() }
  }
}

// 现读一次当前页面的地址（点"获取"时用）：标题没变但地址变了（有的网站换视频不改标题）也能拿到新的
async function refreshCurrent() {
  if (!cur) return null
  const url = await readUrl(cur.hwnd)
  if (url && cur && url !== cur.url) { cur = { ...cur, url, pending: false }; emit() }
  return cur
}

module.exports = { watchBrowser, readUrl, refreshCurrent, cleanTitle, normUrl }
