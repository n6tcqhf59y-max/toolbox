// 装浏览器助手（视频下载器用；小部件 widget.js 里有自己的一份界面流程）：
// ext-install.ps1 先从浏览器自己的界面开扩展页（新建标签页 → 地址栏填地址 → 回车，Edge 不认外部程序传进来的 edge:// 地址），
// 开不成才把地址复制好让用户粘贴回车；扩展页出现后替用户点「开发人员模式」「加载解压缩的扩展」、填文件夹。
//
// installedBrowsers() → ['Edge', 'Chrome', …]（本机装了的）
// installHelper({ browser, dir, onStep(text), log }) → { done: Promise<{ ok, error? }>, kill() }

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { clipboard } = require('electron')

const PAGES = {
  Edge: ['msedge.exe', 'edge://extensions/'], Chrome: ['chrome.exe', 'chrome://extensions/'], Brave: ['brave.exe', 'brave://extensions/'],
}
const STEP = { opening: '正在打开扩展页…', page: '已打开扩展页，正在打开「开发人员模式」…', devmode: '正在点「加载解压缩的扩展」…', dialog: '正在选助手所在的文件夹…' }

function installedBrowsers() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', la = process.env.LOCALAPPDATA || ''
  const has = (...ps) => ps.some((p) => { try { return fs.existsSync(p) } catch { return false } })
  const out = []
  if (has(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))) out.push('Edge')
  if (has(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'))) out.push('Chrome')
  return out
}

function installHelper({ browser, dir, onStep = () => {}, log = () => {} }) {
  const pg = PAGES[browser] || PAGES.Edge
  log(`安装浏览器助手到 ${browser}：${dir}`)
  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ext-install.ps1')], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TBX_EXE: pg[0], TBX_DIR: dir, TBX_URL: pg[1] },
  })
  const killer = setTimeout(() => { try { ps.kill() } catch {} }, 120000)
  let buf = '', result = null
  ps.stdout.setEncoding('utf8')
  ps.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      let m = null
      try { m = JSON.parse(line) } catch { continue }
      if (m.step === 'manual') {
        clipboard.writeText(pg[1])
        onStep(`没能自动打开扩展页：在 ${browser} 地址栏按 Ctrl+L、Ctrl+V、回车（地址 ${pg[1]} 已复制），剩下的工具箱自动点`)
      } else if (m.step) onStep(STEP[m.step] || '')
      else result = m
    }
  })
  ps.on('error', () => {})
  const done = new Promise((resolve) => ps.on('exit', () => {
    clearTimeout(killer)
    const r = result && result.ok ? { ok: true } : { ok: false, error: (result && result.error) || '超时（90 秒内没打开扩展页）' }
    log('安装浏览器助手：' + (r.ok ? '已点完' : '失败 ' + r.error))
    resolve(r)
  }))
  return { done, kill() { try { ps.kill() } catch {} } }
}

module.exports = { installedBrowsers, installHelper, PAGES }
