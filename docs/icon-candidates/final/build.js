// 由 icon.svg / icon-small.svg 生成软件用的全部图标：electron build.js
//   appicon.png（1024）、appicon.ico（16~256 多尺寸，≤48 用简化版）、tray-16/20/24/32.png、tray.png
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..', '..', '..')
const SMALL_MAX = 48
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]

// ICO 容器：每个尺寸直接塞 PNG（Vista 起都支持）
function makeIco(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length)
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4)
  let off = head.length
  pngs.forEach(({ size, buf }, i) => {
    const e = 6 + 16 * i
    head[e] = size >= 256 ? 0 : size; head[e + 1] = size >= 256 ? 0 : size
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6)
    head.writeUInt32LE(buf.length, e + 8); head.writeUInt32LE(off, e + 12)
    off += buf.length
  })
  return Buffer.concat([head, ...pngs.map(p => p.buf)])
}

// 桌面「工具箱.lnk」：资源管理器按图标文件路径缓存图标，appicon.ico 原地覆盖后桌面仍显示旧图。
// 所以按内容哈希复制一份新文件名的 ico 到 %APPDATA%\toolbox，把快捷方式指过去，删掉旧的哈希副本。
function updateDesktopShortcut() {
  const { execFileSync } = require('child_process')
  const crypto = require('crypto')
  const lnk = path.join(process.env.USERPROFILE, 'Desktop', '工具箱.lnk')
  if (!fs.existsSync(lnk)) { console.log('桌面没有 工具箱.lnk，跳过'); return }
  const buf = fs.readFileSync(path.join(root, 'appicon.ico'))
  const dir = path.join(process.env.APPDATA, 'toolbox')
  fs.mkdirSync(dir, { recursive: true })
  const name = `shortcut-icon-${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10)}.ico`
  for (const f of fs.readdirSync(dir)) if (/^shortcut-icon-\w+\.ico$/.test(f) && f !== name) fs.unlinkSync(path.join(dir, f))
  const ico = path.join(dir, name)
  fs.writeFileSync(ico, buf)
  // 路径走环境变量：PowerShell -Command 带中文参数不可靠
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TB_LNK); $s.IconLocation = $env:TB_ICO + ',0'; $s.Save()
    Add-Type -Namespace W -Name S -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b);'
    [W.S]::SHChangeNotify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)`],
    { env: { ...process.env, TB_LNK: lnk, TB_ICO: ico } })
  console.log('桌面快捷方式图标 ->', ico)
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await win.loadURL('data:text/html,<body></body>')
  const render = async (file, size) => {
    const url = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, file)).toString('base64')
    const data = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image(); img.src = ${JSON.stringify(url)}; await img.decode()
      const c = document.createElement('canvas'); c.width = c.height = ${size}
      c.getContext('2d').drawImage(img, 0, 0, ${size}, ${size}); return c.toDataURL('image/png')
    })()`)
    return Buffer.from(data.split(',')[1], 'base64')
  }
  const pick = size => render(size <= SMALL_MAX ? 'icon-small.svg' : 'icon.svg', size)

  fs.writeFileSync(path.join(root, 'appicon.png'), await render('icon.svg', 1024))
  const pngs = []
  for (const size of ICO_SIZES) pngs.push({ size, buf: await pick(size) })
  fs.writeFileSync(path.join(root, 'appicon.ico'), makeIco(pngs))
  for (const size of [16, 20, 24, 32]) fs.writeFileSync(path.join(root, `tray-${size}.png`), await pick(size))
  fs.copyFileSync(path.join(root, 'tray-32.png'), path.join(root, 'tray.png'))
  updateDesktopShortcut()
  // 任务管理器 / 任务栏图标取自 Toolbox.exe 自身的 PE 资源，换了 ico 要重写一遍
  try {
    require('child_process').execFileSync(process.execPath, [path.join(root, 'scripts', 'brand-dev-exe.js'), '--force'],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit' })
  } catch (e) { console.log('品牌化 Toolbox.exe 失败（多半是它正在运行，退出工具箱后重跑 build.js）:', e.message) }
  app.quit()
})
