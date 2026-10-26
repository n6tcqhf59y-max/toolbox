#!/usr/bin/env node
/*
 * 开发运行时的品牌化：让任务栏和任务管理器里显示「工具箱」+ 本软件图标，而不是 Electron 原子。
 * 任务管理器 / 任务栏的图标取自 exe 的 PE 图标资源，名字取自 FileDescription，BrowserWindow 的 icon 管不到。
 * 跟 笔记收纳(Jot.exe)、文件管理器(Nook.exe) 同一套做法：
 *   1. 复制 electron.exe -> Toolbox.exe（保留原文件，npm install 校验和硬编码 electron.exe 的地方照常可用）
 *   2. rcedit 副本：写入 appicon.ico 和版本字符串
 *   3. node_modules/electron/path.txt 指向副本，`electron .` / npm start 也跑它
 * 调用方：postinstall；docs/icon-candidates/final/build.js 换完图标后带 --force 调一次。
 * 幂等：Toolbox.exe 比 electron.exe 和 appicon.ico 都新就跳过（--force 强制重做）。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist')
const SRC_EXE = path.join(DIST, 'electron.exe')
const OUT_EXE = path.join(DIST, 'Toolbox.exe')
const PATH_TXT = path.join(ROOT, 'node_modules', 'electron', 'path.txt')
const ICO = path.join(ROOT, 'appicon.ico')
// 显示名。exe 文件名保持 ASCII：rcedit 和 .vbs 启动器都不认中文路径
const NAME = '工具箱'
// 本项目没装 electron-builder，自带不了 rcedit；兄弟项目里有就借用
const RCEDIT = [
  path.join(ROOT, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe'),
  path.join(ROOT, '..', '笔记收纳', 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe'),
  path.join(ROOT, '..', '文件管理器', 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe'),
  path.join(ROOT, '..', 'claude code', 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe'),
].find(p => fs.existsSync(p))

const log = (...a) => console.log('[brand]', ...a)

if (process.platform !== 'win32') { log('not Windows, nothing to do'); process.exit(0) }
if (!fs.existsSync(SRC_EXE)) { log('no electron.exe yet, skipping'); process.exit(0) }
if (!RCEDIT) { log('rcedit.exe not found, skipping'); process.exit(0) }
if (!fs.existsSync(ICO)) { log('appicon.ico missing, skipping'); process.exit(0) }

try {
  const fresh = fs.existsSync(OUT_EXE) &&
    fs.statSync(OUT_EXE).mtimeMs >= fs.statSync(SRC_EXE).mtimeMs &&
    fs.statSync(OUT_EXE).mtimeMs >= fs.statSync(ICO).mtimeMs
  if (fresh && !process.argv.includes('--force')) {
    log('Toolbox.exe already branded, skipping (pass --force to redo)')
  } else {
    // rcedit 走 ANSI 文件 API，项目路径里有「工具箱」会报 Unable to load file，先在纯 ASCII 临时目录里改
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-'))
    const tmpExe = path.join(tmpDir, 'app.exe')
    const tmpIco = path.join(tmpDir, 'app.ico')
    fs.copyFileSync(SRC_EXE, tmpExe)
    fs.copyFileSync(ICO, tmpIco)
    const version = require(path.join(ROOT, 'package.json')).version
    execFileSync(RCEDIT, [
      tmpExe,
      '--set-icon', tmpIco,
      '--set-version-string', 'CompanyName', NAME,
      '--set-version-string', 'ProductName', NAME,
      '--set-version-string', 'FileDescription', NAME,   // <- 任务管理器那一行的标签
      '--set-version-string', 'InternalName', NAME,
      '--set-version-string', 'OriginalFilename', 'Toolbox.exe',
      '--set-version-string', 'LegalCopyright', NAME,
      '--set-file-version', version,
      '--set-product-version', version,
    ], { stdio: 'inherit' })
    fs.copyFileSync(tmpExe, OUT_EXE)
    fs.rmSync(tmpDir, { recursive: true, force: true })
    log('Toolbox.exe branded')
  }
  if (fs.readFileSync(PATH_TXT, 'utf8').trim() !== 'Toolbox.exe') {
    fs.writeFileSync(PATH_TXT, 'Toolbox.exe')
    log('path.txt -> Toolbox.exe')
  }
} catch (e) {
  // 品牌化只是外观，失败不该挡住安装或换图标。最常见原因：Toolbox.exe 正在运行，退出后重跑即可
  log('branding failed (dev exe stays "Electron"):', e.message)
}
