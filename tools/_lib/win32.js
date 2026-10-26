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

module.exports = { excludeFromCapture, topLevelWindowRects, desktopIconLabels, foregroundWindow, windowInfo }
