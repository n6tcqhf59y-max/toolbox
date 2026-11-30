// 零碎的 Win32 调用。koffi 的 struct/函数名是全局注册的，统一放这里只 load 一次。

let u = null
function user32() {
  if (u) return u
  try {
    const koffi = require('koffi')
    const lib = koffi.load('user32.dll')
    u = { SetWindowDisplayAffinity: lib.func('bool __stdcall SetWindowDisplayAffinity(intptr_t hWnd, uint32_t dwAffinity)') }
  } catch { u = {} }
  return u
}

// 让窗口不出现在任何截屏/录屏里（BitBlt、桌面复制、gdigrab 都算）。
// Windows 在窗口隐藏再显示后会重置这个值，所以每次 show 之后都要再调一次。
function excludeFromCapture(win) {
  const f = user32().SetWindowDisplayAffinity
  if (!f || win.isDestroyed()) return false
  const hwnd = Number(win.getNativeWindowHandle().readBigUInt64LE(0))
  return f(hwnd, 0x11 /* WDA_EXCLUDEFROMCAPTURE */)
}

// 取消排除，让窗口出现在截屏里（截图工具要连译文浮层一起拍时用）。
function includeInCapture(win) {
  const f = user32().SetWindowDisplayAffinity
  if (!f || win.isDestroyed()) return false
  const hwnd = Number(win.getNativeWindowHandle().readBigUInt64LE(0))
  return f(hwnd, 0x00 /* WDA_NONE */)
}

function forEachWindow(fn) {
  try {
    const { BrowserWindow } = require('electron')
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) fn(w) } catch {}
    }
  } catch {}
}

// 把本进程所有 BrowserWindow 都标成排除出截屏（录屏 / 选字翻译定住画面时用）。
function excludeAllWindows() { forEachWindow(excludeFromCapture) }
function includeAllWindows() { forEachWindow(includeInCapture) }

// GDI 按物理像素截一块屏。和桌面复制 / BitBlt 一样会跳过 WDA_EXCLUDEFROMCAPTURE 的窗口
// （屏幕翻译浮层、选字翻译输入台等）；Electron desktopCapturer 在部分环境仍会把它们拍进去。
let cap = null
function captureApi() {
  if (cap) return cap
  try {
    const koffi = require('koffi')
    const user = koffi.load('user32.dll')
    const gdi = koffi.load('gdi32.dll')
    cap = {
      GetDC: user.func('intptr_t __stdcall GetDC(intptr_t hWnd)'),
      ReleaseDC: user.func('int __stdcall ReleaseDC(intptr_t hWnd, intptr_t hDC)'),
      CreateCompatibleDC: gdi.func('intptr_t __stdcall CreateCompatibleDC(intptr_t hdc)'),
      CreateCompatibleBitmap: gdi.func('intptr_t __stdcall CreateCompatibleBitmap(intptr_t hdc, int cx, int cy)'),
      SelectObject: gdi.func('intptr_t __stdcall SelectObject(intptr_t hdc, intptr_t h)'),
      BitBlt: gdi.func('int __stdcall BitBlt(intptr_t hdc, int x, int y, int cx, int cy, intptr_t src, int x1, int y1, uint32_t rop)'),
      GetDIBits: gdi.func('int __stdcall GetDIBits(intptr_t hdc, intptr_t hbm, uint32_t start, uint32_t lines, void *bits, void *bmi, uint32_t usage)'),
      DeleteObject: gdi.func('int __stdcall DeleteObject(intptr_t h)'),
      DeleteDC: gdi.func('int __stdcall DeleteDC(intptr_t hdc)'),
    }
  } catch { cap = {} }
  return cap
}

// 返回 BGRA Buffer；失败抛错。坐标是虚拟桌面物理像素（和 screen.dipToScreenRect 一致）。
function captureScreenRect(x, y, width, height) {
  const a = captureApi()
  if (!a.BitBlt) throw new Error('GDI 截屏不可用')
  width = width | 0; height = height | 0
  if (width < 1 || height < 1) throw new Error('截屏尺寸无效')
  const SRCCOPY = 0x00CC0020
  const hdcScreen = a.GetDC(0)
  if (!hdcScreen) throw new Error('GetDC 失败')
  const hdcMem = a.CreateCompatibleDC(hdcScreen)
  const hbm = a.CreateCompatibleBitmap(hdcScreen, width, height)
  const old = a.SelectObject(hdcMem, hbm)
  try {
    if (!a.BitBlt(hdcMem, 0, 0, width, height, hdcScreen, x | 0, y | 0, SRCCOPY)) {
      throw new Error('BitBlt 失败')
    }
    // BITMAPINFOHEADER 40 字节；biHeight 取负 = 自上而下，Electron createFromBitmap 要 BGRA
    const bmi = Buffer.alloc(40)
    bmi.writeUInt32LE(40, 0)
    bmi.writeInt32LE(width, 4)
    bmi.writeInt32LE(-height, 8)
    bmi.writeUInt16LE(1, 12)
    bmi.writeUInt16LE(32, 14)
    const buf = Buffer.alloc(width * height * 4)
    if (!a.GetDIBits(hdcMem, hbm, 0, height, buf, bmi, 0)) throw new Error('GetDIBits 失败')
    return buf
  } finally {
    a.SelectObject(hdcMem, old)
    a.DeleteObject(hbm)
    a.DeleteDC(hdcMem)
    a.ReleaseDC(0, hdcScreen)
  }
}

// ---- 顶层窗口列表（截图框选时"鼠标放哪自动识别哪个窗口"用） ----
let w = null
function winApi() {
  if (w) return w
  try {
    const koffi = require('koffi')
    const user = koffi.load('user32.dll')
    const dwm = koffi.load('dwmapi.dll')
    koffi.struct('TBX_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
    const proto = koffi.proto('bool __stdcall TBX_EnumProc(intptr_t hwnd, intptr_t lParam)')
    w = {
      koffi, proto,
      EnumWindows: user.func('bool __stdcall EnumWindows(TBX_EnumProc *cb, intptr_t lParam)'),
      IsWindowVisible: user.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
      IsIconic: user.func('bool __stdcall IsIconic(intptr_t hWnd)'),
      GetWindowLongPtrW: user.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)'),
      GetLayeredWindowAttributes: user.func('bool __stdcall GetLayeredWindowAttributes(intptr_t hWnd, _Out_ uint32_t *key, _Out_ uint8_t *alpha, _Out_ uint32_t *flags)'),
      GetClassNameW: user.func('int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint16_t *buf, int n)'),
      // 同一个函数既读矩形（9 = EXTENDED_FRAME_BOUNDS，不含阴影的真实边框）也读 cloaked（14，读 4 字节落在 left）
      DwmGetWindowAttribute: dwm.func('int __stdcall DwmGetWindowAttribute(intptr_t hWnd, uint32_t attr, _Out_ TBX_RECT *pv, uint32_t cb)'),
    }
  } catch { w = {} }
  return w
}

// 按 z 序（最上面的在前）返回所有可见顶层窗口的矩形，物理像素、屏幕坐标：[{ x, y, width, height, cls }]
// 跳过：最小化的、被 DWM 隐藏（cloaked：后台的"Windows 输入体验"、别的虚拟桌面、挂起的 UWP）的、
// 点击穿透的浮层（屏幕翻译浮层、顶部提示这类 WS_EX_TRANSPARENT）、透明度为 0 的分层窗口
// （各种软件藏着的 webview）、桌面本身（Progman / WorkerW，鼠标在桌面上时由调用方当整屏处理）、太小的。
function topLevelWindowRects() {
  const a = winApi()
  if (!a.EnumWindows) return []
  const out = []
  try {
    const cb = a.koffi.register((hwnd) => {
      try {
        if (!a.IsWindowVisible(hwnd) || a.IsIconic(hwnd)) return true
        const ex = Number(a.GetWindowLongPtrW(hwnd, -20 /* GWL_EXSTYLE */))
        if (ex & 0x20 /* WS_EX_TRANSPARENT */) return true
        if (ex & 0x80000 /* WS_EX_LAYERED */) {
          const key = [0], alpha = [0], flags = [0]
          if (a.GetLayeredWindowAttributes(hwnd, key, alpha, flags) && (flags[0] & 2 /* LWA_ALPHA */) && alpha[0] === 0) return true
        }
        const buf = new Uint16Array(128)
        const cls = String.fromCharCode(...buf.slice(0, a.GetClassNameW(hwnd, buf, 128)))
        if (cls === 'Progman' || cls === 'WorkerW') return true
        const c = {}
        if (a.DwmGetWindowAttribute(hwnd, 14, c, 4) === 0 && c.left) return true
        const r = {}
        if (a.DwmGetWindowAttribute(hwnd, 9, r, 16) !== 0) return true
        const width = r.right - r.left, height = r.bottom - r.top
        if (width < 24 || height < 24) return true
        out.push({ x: r.left, y: r.top, width, height, cls })
      } catch {}
      return true
    }, a.koffi.pointer(a.proto))
    try { a.EnumWindows(cb, 0) } finally { a.koffi.unregister(cb) }
  } catch {}
  return out
}

// ---- 桌面图标（选字翻译用来给 OCR 结果分区：并排两个图标的名字常被识别成一行） ----
// 桌面是 explorer 进程里的一个 SysListView32；UIA 在它上面拿不到子项，只能发 LVM_* 消息，
// 结果结构要放在 explorer 进程的内存里（VirtualAllocEx），再读回来。
let k = null
function lvApi() {
  if (k) return k
  try {
    const koffi = require('koffi')
    const user = koffi.load('user32.dll'), kern = koffi.load('kernel32.dll')
    koffi.struct('TBX_POINT', { x: 'int32', y: 'int32' })
    k = {
      FindWindowExW: user.func('intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, str16 cls, str16 title)'),
      SendMessageW: user.func('intptr_t __stdcall SendMessageW(intptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)'),
      GetWindowThreadProcessId: user.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *pid)'),
      ClientToScreen: user.func('bool __stdcall ClientToScreen(intptr_t hWnd, _Inout_ TBX_POINT *pt)'),
      IsWindowVisible: user.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
      OpenProcess: kern.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
      CloseHandle: kern.func('bool __stdcall CloseHandle(intptr_t h)'),
      VirtualAllocEx: kern.func('intptr_t __stdcall VirtualAllocEx(intptr_t h, intptr_t addr, uintptr_t size, uint32_t type, uint32_t protect)'),
      VirtualFreeEx: kern.func('bool __stdcall VirtualFreeEx(intptr_t h, intptr_t addr, uintptr_t size, uint32_t type)'),
      WriteProcessMemory: kern.func('bool __stdcall WriteProcessMemory(intptr_t h, intptr_t addr, void *buf, uintptr_t n, intptr_t written)'),
      ReadProcessMemory: kern.func('bool __stdcall ReadProcessMemory(intptr_t h, intptr_t addr, _Out_ void *buf, uintptr_t n, intptr_t read)'),
    }
  } catch { k = {} }
  return k
}

function desktopListView(a) {
  const find = (p, cls) => a.FindWindowExW(p, 0, cls, null)
  let dv = find(find(0, 'Progman'), 'SHELLDLL_DefView')
  // 换过壁纸 / 开过 Win+Tab 之后，桌面图标会挂到某个 WorkerW 下面
  for (let w = 0; !dv;) {
    w = a.FindWindowExW(0, w, 'WorkerW', null)
    if (!w) break
    dv = find(w, 'SHELLDLL_DefView')
  }
  return dv ? find(dv, 'SysListView32') : 0
}

// 返回桌面上每个图标名字所在的矩形：[{ name, x, y, width, height }]，物理像素、屏幕坐标。
// 桌面图标被隐藏（右键 → 查看 → 显示桌面图标 关掉）或拿不到时返回 []。
function desktopIconLabels() {
  const a = lvApi()
  if (!a.SendMessageW) return []
  const lv = desktopListView(a)
  if (!lv || !a.IsWindowVisible(lv)) return []
  const n = Number(a.SendMessageW(lv, 0x1004 /* LVM_GETITEMCOUNT */, 0, 0))
  if (!(n > 0)) return []
  const pid = [0]
  a.GetWindowThreadProcessId(lv, pid)
  const h = a.OpenProcess(0x0008 | 0x0010 | 0x0020 /* VM_OPERATION | VM_READ | VM_WRITE */, false, pid[0])
  if (!h) return []
  const SIZE = 4096
  const mem = a.VirtualAllocEx(h, 0, SIZE, 0x3000 /* COMMIT|RESERVE */, 0x04 /* READWRITE */)
  const out = []
  try {
    if (!mem) return []
    const org = { x: 0, y: 0 }
    a.ClientToScreen(lv, org)
    const rect = Buffer.alloc(16), item = Buffer.alloc(88), text = Buffer.alloc(520)
    for (let i = 0; i < Math.min(n, 1000); i++) {
      rect.fill(0); rect.writeInt32LE(2 /* LVIR_LABEL */, 0)
      a.WriteProcessMemory(h, mem, rect, 16, 0)
      if (!Number(a.SendMessageW(lv, 0x100E /* LVM_GETITEMRECT */, i, mem))) continue
      a.ReadProcessMemory(h, mem, rect, 16, 0)
      const l = rect.readInt32LE(0), t = rect.readInt32LE(4), r = rect.readInt32LE(8), b = rect.readInt32LE(12)
      // LVITEMW（64 位）：iSubItem@8 = 0，pszText@24 指向同一块内存的 +128，cchTextMax@32
      item.fill(0)
      item.writeBigInt64LE(BigInt(mem) + 128n, 24)
      item.writeInt32LE(260, 32)
      a.WriteProcessMemory(h, mem, item, 88, 0)
      const len = Number(a.SendMessageW(lv, 0x1073 /* LVM_GETITEMTEXTW */, i, mem))
      let name = ''
      if (len > 0) { a.ReadProcessMemory(h, mem + 128, text, Math.min(520, len * 2), 0); name = text.toString('utf16le', 0, Math.min(520, len * 2)) }
      if (r - l < 4 || b - t < 4) continue
      out.push({ name, x: org.x + l, y: org.y + t, width: r - l, height: b - t })
    }
  } catch {} finally {
    if (mem) a.VirtualFreeEx(h, mem, 0, 0x8000 /* MEM_RELEASE */)
    a.CloseHandle(h)
  }
  return out
}

// ---- 前台窗口（视频 / 音频获取：跟踪用户正在看的浏览器窗口） ----
let f = null
function fgApi() {
  if (f) return f
  try {
    const koffi = require('koffi')
    const user = koffi.load('user32.dll'), kern = koffi.load('kernel32.dll')
    f = {
      GetForegroundWindow: user.func('intptr_t __stdcall GetForegroundWindow()'),
      GetWindowTextW: user.func('int __stdcall GetWindowTextW(intptr_t hWnd, _Out_ uint16_t *buf, int n)'),
      GetClassNameW: user.func('int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint16_t *buf, int n)'),
      GetWindowThreadProcessId: user.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *pid)'),
      IsWindow: user.func('bool __stdcall IsWindow(intptr_t hWnd)'),
      IsIconic: user.func('bool __stdcall IsIconic(intptr_t hWnd)'),
      OpenProcess: kern.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
      CloseHandle: kern.func('bool __stdcall CloseHandle(intptr_t h)'),
      QueryFullProcessImageNameW: kern.func('bool __stdcall QueryFullProcessImageNameW(intptr_t h, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)'),
    }
  } catch { f = {} }
  return f
}
const exeCache = new Map() // pid -> exe 文件名（小写）
function windowText(a, fn, hwnd, n) {
  const buf = new Uint16Array(n)
  const len = a[fn](hwnd, buf, n)
  return len > 0 ? String.fromCharCode(...buf.slice(0, len)) : ''
}
// 窗口的进程 exe 名（小写，不带路径）、标题、类名。拿不到返回 null
function windowInfo(hwnd) {
  const a = fgApi()
  if (!a.IsWindow || !hwnd || !a.IsWindow(hwnd)) return null
  try {
    const pid = [0]
    a.GetWindowThreadProcessId(hwnd, pid)
    let exe = exeCache.get(pid[0])
    if (exe === undefined) {
      exe = ''
      const h = a.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid[0])
      if (h) {
        const buf = new Uint16Array(1024), size = [1024]
        if (a.QueryFullProcessImageNameW(h, 0, buf, size)) exe = String.fromCharCode(...buf.slice(0, size[0])).split(/[\\/]/).pop().toLowerCase()
        a.CloseHandle(h)
      }
      if (exeCache.size > 200) exeCache.clear()
      exeCache.set(pid[0], exe)
    }
    return { hwnd: Number(hwnd), pid: pid[0], exe, title: windowText(a, 'GetWindowTextW', hwnd, 512), cls: windowText(a, 'GetClassNameW', hwnd, 128), iconic: !!a.IsIconic(hwnd) }
  } catch { return null }
}
function foregroundWindow() {
  const a = fgApi()
  if (!a.GetForegroundWindow) return null
  return windowInfo(Number(a.GetForegroundWindow()))
}


// ---- 浏览器窗口：拦截关闭（缩到任务栏）、置顶（视频下载「显示页面」）----
// WH_MOUSE_LL / WH_KEYBOARD_LL 在安装它的进程里回调，不需要注入 DLL。
// 只拦我们登记过的 HWND（工具箱开出来的那个缓存窗口），不动用户自己的其它浏览器窗口。
let hookA = null
function hookApi() {
  if (hookA) return hookA
  try {
    winApi()   // 先注册 TBX_EnumProc，下面 EnumWindows 要用
    const koffi = require('koffi')
    const user = koffi.load('user32.dll')
    koffi.struct('TBX_HOOKPT', { x: 'int32', y: 'int32' })
    koffi.struct('TBX_MSLLHOOK', { x: 'int32', y: 'int32', mouseData: 'uint32', flags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr' })
    koffi.struct('TBX_KBDLLHOOK', { vkCode: 'uint32', scanCode: 'uint32', flags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr' })
    koffi.struct('TBX_HOOKRECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
    const hookProto = koffi.proto('intptr_t __stdcall TBX_LLHook(int nCode, uintptr_t wParam, intptr_t lParam)')
    hookA = {
      koffi, hookProto,
      SetWindowsHookExW: user.func('intptr_t __stdcall SetWindowsHookExW(int idHook, TBX_LLHook *lpfn, intptr_t hmod, uint32_t dwThreadId)'),
      UnhookWindowsHookEx: user.func('bool __stdcall UnhookWindowsHookEx(intptr_t hhk)'),
      CallNextHookEx: user.func('intptr_t __stdcall CallNextHookEx(intptr_t hhk, int nCode, uintptr_t wParam, intptr_t lParam)'),
      WindowFromPoint: user.func('intptr_t __stdcall WindowFromPoint(TBX_HOOKPT pt)'),
      GetAncestor: user.func('intptr_t __stdcall GetAncestor(intptr_t hWnd, uint32_t flags)'),
      SendMessageW: user.func('intptr_t __stdcall SendMessageW(intptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)'),
      GetForegroundWindow: user.func('intptr_t __stdcall GetForegroundWindow()'),
      SetWindowPos: user.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t insertAfter, int X, int Y, int cx, int cy, uint32_t flags)'),
      ShowWindow: user.func('bool __stdcall ShowWindow(intptr_t hWnd, int nCmdShow)'),
      IsIconic: user.func('bool __stdcall IsIconic(intptr_t hWnd)'),
      IsWindow: user.func('bool __stdcall IsWindow(intptr_t hWnd)'),
      GetWindowRect: user.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ TBX_HOOKRECT *rc)'),
      GetKeyState: user.func('int16 __stdcall GetKeyState(int nVirtKey)'),
      GetClassNameW: user.func('int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint16_t *buf, int n)'),
      EnumWindows: user.func('bool __stdcall EnumWindows(TBX_EnumProc *cb, intptr_t lParam)'),
      IsWindowVisible: user.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
      GetSystemMetrics: user.func('int __stdcall GetSystemMetrics(int nIndex)'),
    }
  } catch { hookA = {} }
  return hookA
}

const BROWSER_EXE = /^(chrome|msedge|brave|opera|chromium)(\.exe)?$/i
const tracked = new Map()   // hwnd -> () => void  用户点关闭 / Alt+F4 / Ctrl+W 时回调（最小化键交给系统，任务栏照常）
let mouseHandle = 0, kbdHandle = 0, mouseCb = null, kbdCb = null

function hookClassName(a, hwnd) {
  if (!a.GetClassNameW || !hwnd) return ''
  const buf = new Uint16Array(128)
  const n = a.GetClassNameW(hwnd, buf, 128)
  return n > 0 ? String.fromCharCode(...buf.slice(0, n)) : ''
}

function listBrowserTopHwnds() {
  const a = hookApi()
  if (!a.EnumWindows) return []
  const out = []
  try {
    const proto = winApi().proto
    if (!proto) return []
    const cb = a.koffi.register((hwnd) => {
      try {
        if (!a.IsWindowVisible(hwnd) || a.IsIconic(hwnd)) return true
        const cls = hookClassName(a, hwnd)
        if (cls !== 'Chrome_WidgetWin_1') return true
        const info = windowInfo(hwnd)
        if (!info || !BROWSER_EXE.test(info.exe)) return true
        out.push(Number(hwnd))
      } catch {}
      return true
    }, a.koffi.pointer(proto))
    try { a.EnumWindows(cb, 0) } finally { a.koffi.unregister(cb) }
  } catch {}
  return out
}

function snapshotBrowserWindows() { return new Set(listBrowserTopHwnds()) }

function waitNewBrowserWindow(prev, ms = 2000) {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      const added = listBrowserTopHwnds().filter((h) => !prev.has(h))
      if (added.length) return resolve(added[0])
      if (Date.now() - t0 >= ms) return resolve(0)
      setTimeout(tick, 50)
    }
    tick()
  })
}

function rootOf(a, hwnd) {
  if (!hwnd) return 0
  try { return Number(a.GetAncestor(hwnd, 2 /* GA_ROOT */) || hwnd) } catch { return Number(hwnd) }
}

function trackedRoot(hwnd) {
  const n = Number(hwnd)
  if (tracked.has(n)) return n
  // 点在子窗口上时走到顶层再对一次
  const a = hookApi()
  const r = rootOf(a, n)
  return tracked.has(r) ? r : 0
}

function makeLParam(x, y) {
  const u = (n) => (n < 0 ? n + 0x10000 : n) & 0xFFFF
  return u(x) | (u(y) << 16)
}

function eatIfTrackedClose(hwnd, x, y) {
  const a = hookApi()
  const root = trackedRoot(hwnd) || (x != null && y != null ? trackedRoot(a.WindowFromPoint({ x, y })) : 0)
  if (!root) return 0
  if (x != null && y != null && a.SendMessageW) {
    const hit = Number(a.SendMessageW(root, 0x0084 /* WM_NCHITTEST */, 0, makeLParam(x, y)))
    // 只拦关闭（20）。最小化键交给系统，和点任务栏缩小一样。
    if (hit !== 20) return 0
  }
  const fn = tracked.get(root)
  if (fn) setTimeout(() => { try { fn() } catch {} }, 0)
  return root
}

function mouseProc(nCode, wParam, lParam) {
  const a = hookApi()
  try {
    if (nCode >= 0 && (Number(wParam) === 0x0201 /* WM_LBUTTONDOWN */) && tracked.size) {
      const info = a.koffi.decode(lParam, 'TBX_MSLLHOOK')
      if (eatIfTrackedClose(0, info.x, info.y)) return 1
    }
  } catch {}
  return a.CallNextHookEx ? a.CallNextHookEx(mouseHandle, nCode, wParam, lParam) : 0
}

function kbdProc(nCode, wParam, lParam) {
  const a = hookApi()
  try {
    const wp = Number(wParam)
    if (nCode >= 0 && (wp === 0x0100 || wp === 0x0104) && tracked.size) {
      const info = a.koffi.decode(lParam, 'TBX_KBDLLHOOK')
      const fg = trackedRoot(a.GetForegroundWindow())
      if (fg) {
        const vk = info.vkCode
        const alt = !!(info.flags & 0x20) || !!(a.GetKeyState(0x12) & 0x8000)
        const ctrl = !!(a.GetKeyState(0x11) & 0x8000)
        // Alt+F4、Ctrl+W、Ctrl+F4：当成关闭，改成缩到任务栏，不让页面被干掉
        if ((alt && vk === 0x73) || (ctrl && (vk === 0x57 || vk === 0x73))) {
          const fn = tracked.get(fg)
          if (fn) setTimeout(() => { try { fn() } catch {} }, 0)
          return 1
        }
      }
    }
  } catch {}
  return a.CallNextHookEx ? a.CallNextHookEx(kbdHandle, nCode, wParam, lParam) : 0
}

function ensureHooks() {
  const a = hookApi()
  if (!a.SetWindowsHookExW) return
  if (!mouseHandle) {
    mouseCb = a.koffi.register(mouseProc, a.koffi.pointer(a.hookProto))
    mouseHandle = a.SetWindowsHookExW(14 /* WH_MOUSE_LL */, mouseCb, 0, 0)
  }
  if (!kbdHandle) {
    kbdCb = a.koffi.register(kbdProc, a.koffi.pointer(a.hookProto))
    kbdHandle = a.SetWindowsHookExW(13 /* WH_KEYBOARD_LL */, kbdCb, 0, 0)
  }
}

function removeHooks() {
  const a = hookApi()
  if (mouseHandle && a.UnhookWindowsHookEx) { try { a.UnhookWindowsHookEx(mouseHandle) } catch {} ; mouseHandle = 0 }
  if (kbdHandle && a.UnhookWindowsHookEx) { try { a.UnhookWindowsHookEx(kbdHandle) } catch {} ; kbdHandle = 0 }
  // 回调指针要一直留到卸钩之后；卸完可以 unregister
  try { if (mouseCb && a.koffi) a.koffi.unregister(mouseCb) } catch {}
  try { if (kbdCb && a.koffi) a.koffi.unregister(kbdCb) } catch {}
  mouseCb = kbdCb = null
}

function watchBrowserWindow(hwnd, onCloseAttempt) {
  const n = Number(hwnd)
  if (!n) return
  tracked.set(n, onCloseAttempt)
  ensureHooks()
}

function unwatchBrowserWindow(hwnd) {
  tracked.delete(Number(hwnd))
  if (!tracked.size) removeHooks()
}

function unwatchAllBrowserWindows() {
  tracked.clear()
  removeHooks()
}

function setWindowRect(hwnd, r, topmost, opts = {}) {
  const a = hookApi()
  if (!a.SetWindowPos || !hwnd) return false
  try {
    if (a.IsIconic && a.IsIconic(hwnd) && a.ShowWindow) a.ShowWindow(hwnd, 9 /* SW_RESTORE */)
    const insert = topmost ? -1 : -2   // HWND_TOPMOST / HWND_NOTOPMOST
    // SHOWWINDOW：保持 WS_VISIBLE，不用 SW_HIDE。NOSENDCHANGING 减轻系统把窗口拽回屏内。
    let flags = 0x0010 /* SWP_NOACTIVATE */ | 0x0040 /* SWP_SHOWWINDOW */
    if (opts.noSendChanging) flags |= 0x0400 /* SWP_NOSENDCHANGING */
    return !!a.SetWindowPos(hwnd, insert, r.x, r.y, r.width, r.height, flags)
  } catch { return false }
}

function getWindowRect(hwnd) {
  const a = hookApi()
  if (!a.GetWindowRect || !hwnd) return null
  try {
    const rc = {}
    if (!a.GetWindowRect(hwnd, rc)) return null
    return { x: rc.left, y: rc.top, width: rc.right - rc.left, height: rc.bottom - rc.top }
  } catch { return null }
}

// 全部显示器拼起来的虚拟桌面，物理像素（和 SetWindowPos 同一套坐标）
function virtualScreenRect() {
  const a = hookApi()
  if (!a.GetSystemMetrics) return null
  try {
    return {
      x: a.GetSystemMetrics(76 /* SM_XVIRTUALSCREEN */),
      y: a.GetSystemMetrics(77 /* SM_YVIRTUALSCREEN */),
      width: a.GetSystemMetrics(78 /* SM_CXVIRTUALSCREEN */),
      height: a.GetSystemMetrics(79 /* SM_CYVIRTUALSCREEN */),
    }
  } catch { return null }
}

function rectIntersectsVirtual(r) {
  const v = virtualScreenRect()
  if (!v || !r || r.width <= 0 || r.height <= 0) return false
  return r.x < v.x + v.width && r.x + r.width > v.x && r.y < v.y + v.height && r.y + r.height > v.y
}

function offscreenRect(size) {
  const v = virtualScreenRect()
  if (!v) return null
  const w = size && size.width > 0 ? size.width : 1280
  const h = size && size.height > 0 ? size.height : 800
  // 整窗放到虚拟桌面右侧以外，不会落到第二块屏上
  return { x: v.x + v.width + 80, y: v.y, width: w, height: h }
}

function placeWindowOffscreen(hwnd) {
  if (!isWindowAlive(hwnd)) return false
  const cur = getWindowRect(hwnd) || { width: 1280, height: 800 }
  const dest = offscreenRect(cur)
  if (!dest) return false
  return setWindowRect(hwnd, dest, false, { noSendChanging: true })
}

function windowIsOnAnyMonitor(hwnd) {
  const r = getWindowRect(hwnd)
  return !!(r && rectIntersectsVirtual(r))
}

function restoreIfMinimized(hwnd) {
  const a = hookApi()
  if (!a.IsIconic || !hwnd || !a.IsWindow || !a.IsWindow(hwnd)) return false
  if (!a.IsIconic(hwnd)) return false
  try { a.ShowWindow(hwnd, 9 /* SW_RESTORE */); return true } catch { return false }
}

// 和点窗口缩小键一样：SW_MINIMIZE，会出现在任务栏，不是 SW_HIDE，也不是移出屏幕。
function minimizeWindow(hwnd) {
  const a = hookApi()
  if (!a.ShowWindow || !hwnd || !a.IsWindow || !a.IsWindow(hwnd)) return false
  try { return !!a.ShowWindow(hwnd, 6 /* SW_MINIMIZE */) } catch { return false }
}

function isWindowMinimized(hwnd) {
  const a = hookApi()
  return !!(hwnd && a.IsIconic && a.IsWindow && a.IsWindow(hwnd) && a.IsIconic(hwnd))
}

function isWindowAlive(hwnd) {
  const a = hookApi()
  return !!(hwnd && a.IsWindow && a.IsWindow(hwnd))
}


module.exports = {
  excludeFromCapture, includeInCapture, excludeAllWindows, includeAllWindows,
  captureScreenRect,
  topLevelWindowRects, desktopIconLabels, foregroundWindow, windowInfo,
  snapshotBrowserWindows, waitNewBrowserWindow, watchBrowserWindow, unwatchBrowserWindow,
  unwatchAllBrowserWindows, setWindowRect, restoreIfMinimized, isWindowAlive,
  getWindowRect, minimizeWindow, isWindowMinimized,
}
