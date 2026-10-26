const { execFile } = require('child_process')

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 把文件放进剪贴板（资源管理器 / 微信 / QQ 里可以直接粘贴成文件）。
// Electron 的 clipboard 写不了 CF_HDROP 文件列表，借 PowerShell 的 Set-Clipboard -Path。
function copyFileToClipboard(file) {
  return new Promise((resolve) => {
    // 路径走环境变量：-Command 后面跟的参数不会进 $args，中文/空格也不用转义
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', 'Set-Clipboard -LiteralPath $env:TOOLBOX_CLIP_FILE'],
      { windowsHide: true, env: { ...process.env, TOOLBOX_CLIP_FILE: file } }, (err) => resolve(!err))
  })
}

module.exports = { stamp, sleep, copyFileToClipboard }
