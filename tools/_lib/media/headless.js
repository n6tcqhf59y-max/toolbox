// 工具箱自己起的无头浏览器（2026-10 用户要求：转缓存默认不要弹窗口）。
// 用本机已装的 Edge / Chrome 以 --headless=new 起一个独立配置的实例（看不见任何窗口），装上 browser-ext-headless 那份助手
// （报名带 -headless 后缀，ext-bridge 把它和用户平时用的浏览器分开），起始页开工具箱通道的 /blank，content.js 注进去报信就算连上。
// 登录信息：downloader 从用户平时的浏览器拿到 cookie 后用 bridge.setCookies 灌进来。
// 起不来 / 20 秒没连上 / 页面拿不到视频 → downloader 退回用户浏览器里开小窗口那条路。
// 用完 90 秒没新活自动关掉；dispose 时关掉。配置目录 userData/headless-profile（每次起之前清掉，清不掉说明旧进程没死，换一个目录）。
//
// available() → bool                     本机有没有 Edge / Chrome
// ensure({ userData, log }) → Promise<{ br, release() }>   起好并连上（单例），br = 'Edge-headless' 之类；用完 release()，没人用了才开始计 90 秒
// stop()                                  关掉
// 测试：环境变量 TBX_HEADLESS_PORT=9350 给它开调试端口，能用 CDP 进去看页面

const fs = require('fs')
const path = require('path')
const { spawn, execFile } = require('child_process')
const bridge = require('./ext-bridge')

const IDLE_MS = 90000
let proc = null, brand = '', starting = null, idleTimer = null, profileDir = '', users = 0

function findExe() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', la = process.env.LOCALAPPDATA || ''
  const cands = [
    ['Edge', path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')], ['Edge', path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')],
    ['Chrome', path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe')], ['Chrome', path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    ['Chrome', path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe')],
  ]
  for (const [name, exe] of cands) {
    if (!fs.existsSync(exe)) continue
    let ver = ''
    try { ver = fs.readdirSync(path.dirname(exe)).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort((a, b) => cmpVer(b, a))[0] || '' } catch {}
    return { name, exe, ver }
  }
  return null
}
const cmpVer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0 }
function available() { return !!findExe() }

// 和真浏览器一样的 UA（新无头模式默认带 HeadlessChrome，网站一看就知道）；Chrome 的 UA 版本号只保留大版本
function userAgent(b) {
  const major = (b.ver || '120').split('.')[0]
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` + (b.name === 'Edge' ? ` Edg/${major}.0.0.0` : '')
}

function touch() {
  clearTimeout(idleTimer)
  if (users <= 0) idleTimer = setTimeout(stop, IDLE_MS)
}
function hold() {
  users++
  clearTimeout(idleTimer)
  let done = false
  return { br: brand, release() { if (done) return; done = true; users = Math.max(0, users - 1); touch() } }
}

function stop() {
  clearTimeout(idleTimer); idleTimer = null
  const p = proc
  proc = null; brand = ''
  if (p && p.pid) { try { execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {}) } catch {} }
}

function freshProfile(userData) {
  const base = path.join(userData, 'headless-profile')
  // 上次的目录能删就删（里面只有临时灌进去的 cookie）；删不掉 = 旧进程还占着，换一个
  try { for (const d of fs.readdirSync(userData)) if (/^headless-profile/.test(d)) fs.rmSync(path.join(userData, d), { recursive: true, force: true }) } catch {}
  for (const d of [base, base + '-' + process.pid, base + '-' + Date.now()]) {
    try { if (fs.existsSync(d)) continue; fs.mkdirSync(d, { recursive: true }); return d } catch {}
  }
  return base + '-' + Date.now()
}

function ensure({ userData, log = () => {} }) {
  const connected = () => bridge.connectedBrowsers({ headless: true })[0] || ''
  if (proc && connected()) { brand = connected(); return Promise.resolve(hold()) }
  if (starting) return starting
  starting = (async () => {
    stop()
    const b = findExe()
    if (!b) throw new Error('本机没有 Edge / Chrome')
    const port = bridge.port()
    if (!port) throw new Error('浏览器助手通道没开')
    profileDir = freshProfile(userData)
    const args = [
      '--headless=new', `--user-data-dir=${profileDir}`, `--load-extension=${bridge.state().headlessDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch,CalculateNativeWinOcclusion',
      '--disable-blink-features=AutomationControlled', `--user-agent=${userAgent(b)}`,
      '--window-size=1280,800', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-timer-throttling', '--lang=zh-CN',
    ]
    if (process.env.TBX_HEADLESS_PORT) args.push('--remote-debugging-port=' + process.env.TBX_HEADLESS_PORT)
    args.push(`http://127.0.0.1:${port}/blank`)
    log(`起无头浏览器 ${b.name} ${b.ver}：${profileDir}`)
    const t0 = Date.now()
    const p = spawn(b.exe, args, { windowsHide: true, stdio: 'ignore' })
    proc = p
    let exited = false
    p.on('error', (e) => { exited = true; log('无头浏览器起不来：' + e.message) })
    p.on('exit', (code) => { exited = true; if (proc === p) { proc = null; brand = '' }; log(`无头浏览器退出（${code}）`) })
    for (let i = 0; i < 100 && proc === p; i++) {
      await new Promise((r) => setTimeout(r, 200))
      const br = connected()
      if (br && br.startsWith(b.name)) { brand = br; log(`无头浏览器已连上（${br}，${Date.now() - t0}ms）`); return hold() }
    }
    stop()
    throw new Error(exited ? '无头浏览器自己退出了' : '无头浏览器 20 秒内没连上助手')
  })().finally(() => { starting = null })
  return starting
}

module.exports = { available, ensure, stop }
