// Wallpaper-only background source (2026-10-03, experimental — BG_SOURCE in
// main.js picks between this and the original desktopCapturer snapshot).
//
// Instead of photographing the screen (which shows whatever windows and
// desktop icons sit behind us), rebuild what the bare wallpaper looks like on
// the display we are on: read the wallpaper file + its fit style from the
// system, and lay it out the way Windows does, at the display's PHYSICAL
// resolution so it lines up with the shader's uScreenSize exactly.
//
// Nothing here touches window affinity: there is no screen capture, so there
// is no exclusion window during which the user's screenshot tools miss us.
//
// Not handled: per-monitor different wallpapers (IDesktopWallpaper COM) — every
// monitor gets the one global wallpaper.

const fs = require('fs')
const path = require('path')
const koffi = require('koffi')
const { nativeImage, screen } = require('electron')

let SPI = null, RGV = null
try {
  SPI = koffi.load('user32.dll').func('bool __stdcall SystemParametersInfoW(uint32_t a, uint32_t p, void *pv, uint32_t w)')
  // HKEY is a sign-extended LONG on x64 (HKEY_CURRENT_USER = (LONG)0x80000001),
  // hence intptr_t + a negative number rather than uint64 + 0x80000001.
  RGV = koffi.load('advapi32.dll').func('long __stdcall RegGetValueW(intptr_t h, str16 s, str16 v, uint32_t f, void *t, void *d, _Inout_ uint32_t *cb)')
} catch (e) {
  console.error('[wallpaper] koffi bindings failed:', e.message)
}

const HKCU = -2147483647
const SPI_GETDESKWALLPAPER = 0x73
const RRF_RT_REG_SZ = 0x2

function regSz(sub, name) {
  if (!RGV) return null
  try {
    const d = Buffer.alloc(2048), cb = [d.length]
    if (RGV(HKCU, sub, name, RRF_RT_REG_SZ, null, d, cb)) return null
    return d.toString('utf16le', 0, cb[0]).replace(/\0[\s\S]*$/, '')
  } catch { return null }
}

function wallpaperPath() {
  let p = ''
  if (SPI) {
    try {
      const b = Buffer.alloc(2048)
      SPI(SPI_GETDESKWALLPAPER, 1024, b, 0)
      const s = b.toString('utf16le')
      p = s.slice(0, s.indexOf('\0') < 0 ? s.length : s.indexOf('\0'))
    } catch {}
  }
  if (!p) p = regSz('Control Panel\\Desktop', 'WallPaper') || ''
  // A path that is set but gone (slideshow / Bing / Spotlight rotated the file
  // away) — Windows keeps the image it actually applied here.
  if (p && !fs.existsSync(p)) {
    const t = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper')
    p = fs.existsSync(t) ? t : ''
  }
  return p // '' = solid colour, no picture
}

// WallpaperStyle: 0 center (tile if TileWallpaper=1), 2 stretch, 6 fit,
// 10 fill, 22 span.
function wallpaperStyle() {
  const st = regSz('Control Panel\\Desktop', 'WallpaperStyle') || '10'
  const tile = regSz('Control Panel\\Desktop', 'TileWallpaper') === '1'
  if (st === '0') return tile ? 'tile' : 'center'
  return { '2': 'stretch', '6': 'fit', '10': 'fill', '22': 'span' }[st] || 'fill'
}

function bgColor() {
  const m = /^(\d+)\s+(\d+)\s+(\d+)/.exec(regSz('Control Panel\\Colors', 'Background') || '')
  return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0]
}

// Display rect in physical pixels.
function physRect(d) {
  try { return screen.dipToScreenRect(null, d.bounds) } catch {}
  const sf = d.scaleFactor || 1
  return { x: Math.round(d.bounds.x * sf), y: Math.round(d.bounds.y * sf),
           width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) }
}

// Cheap fingerprint of everything the composed image depends on — sub-ms
// (one SPI call, three registry reads, one stat), so it can be polled to
// notice wallpaper changes without composing anything.
function wallpaperKey(d) {
  const p = wallpaperPath()
  let st = ''
  if (p) { try { const s = fs.statSync(p); st = s.size + ':' + s.mtimeMs } catch {} }
  const r = physRect(d)
  return [p, st, wallpaperStyle(), bgColor().join(','), d.id, r.x, r.y, r.width, r.height,
          wallpaperStyle() === 'span' ? JSON.stringify(screen.getAllDisplays().map(physRect)) : ''].join('|')
}

// Copy src (BGRA, sw×sh) into dst (BGRA, W×H) with its top-left at (ox, oy),
// clipped to dst.
// Copy src (BGRA, sw×sh) into dst (BGRA, W×H) with its top-left at (ox, oy),
// clipped to dst AND to the clip rect [cx0,cy0)–[cx1,cy1) (dst coords) — the
// clip keeps one display's letterbox / overflow from bleeding onto a
// neighbouring display in the whole-desktop canvas.
function blit(dst, W, H, src, sw, sh, ox, oy, clip) {
  const c = clip || { x0: 0, y0: 0, x1: W, y1: H }
  const x0 = Math.max(0, c.x0, ox), x1 = Math.min(W, c.x1, ox + sw)
  if (x1 <= x0) return
  for (let y = Math.max(0, c.y0, oy), y1 = Math.min(H, c.y1, oy + sh); y < y1; y++) {
    const sy = y - oy
    src.copy(dst, (y * W + x0) * 4, (sy * sw + (x0 - ox)) * 4, (sy * sw + (x1 - ox)) * 4)
  }
}

function unionRect(rects) {
  const x0 = Math.min(...rects.map((a) => a.x)), y0 = Math.min(...rects.map((a) => a.y))
  return { x: x0, y: y0,
           width: Math.max(...rects.map((a) => a.x + a.width)) - x0,
           height: Math.max(...rects.map((a) => a.y + a.height)) - y0 }
}

// The whole virtual desktop in physical px: the bounding box of every display.
function virtualRect() {
  return unionRect(screen.getAllDisplays().map(physRect))
}

// Paint the wallpaper of every display in `displays` (physical rects) onto a
// canvas whose top-left sits at physical (C.x, C.y) and is C.width×C.height.
// Each display gets its own layout (fill/fit/… against its own size, as
// Windows does); "span" lays one picture over the bounding box of ALL displays.
function paint(C, displays) {
  const W = C.width, H = C.height
  const [cr, cg, cb] = bgColor()
  const out = Buffer.alloc(W * H * 4)
  for (let i = 0; i < out.length; i += 4) { out[i] = cb; out[i + 1] = cg; out[i + 2] = cr; out[i + 3] = 255 }

  const p = wallpaperPath()
  let img = null
  if (p) {
    img = nativeImage.createFromBuffer(fs.readFileSync(p))
    if (img.isEmpty()) img = nativeImage.createFromPath(p)
    if (img.isEmpty()) img = null
  }
  if (img) {
    const { width: iw, height: ih } = img.getSize()
    const style = wallpaperStyle()
    const all = screen.getAllDisplays().map(physRect)
    const cache = new Map() // same placement size on two displays → resize once
    const sizedBitmap = (pw, ph) => {
      const k = pw + 'x' + ph
      if (!cache.has(k)) {
        const s = (pw === iw && ph === ih) ? img : img.resize({ width: pw, height: ph, quality: 'best' })
        const sz = s.getSize()
        cache.set(k, { bmp: s.toBitmap(), w: sz.width, h: sz.height })
      }
      return cache.get(k)
    }
    for (const r of displays) {
      const clip = { x0: r.x - C.x, y0: r.y - C.y, x1: r.x - C.x + r.width, y1: r.y - C.y + r.height }
      if (style === 'tile') {
        const t = sizedBitmap(iw, ih)
        for (let ty = 0; ty < r.height; ty += ih) for (let tx = 0; tx < r.width; tx += iw)
          blit(out, W, H, t.bmp, t.w, t.h, clip.x0 + tx, clip.y0 + ty, clip)
        continue
      }
      const F = style === 'span' ? unionRect(all) : r
      let pw, ph
      if (style === 'center') { pw = iw; ph = ih }
      else if (style === 'stretch') { pw = F.width; ph = F.height }
      else {
        const s = style === 'fit' ? Math.min(F.width / iw, F.height / ih) : Math.max(F.width / iw, F.height / ih)
        pw = Math.round(iw * s); ph = Math.round(ih * s)
      }
      const t = sizedBitmap(pw, ph)
      const ox = F.x + Math.round((F.width - t.w) / 2) - C.x
      const oy = F.y + Math.round((F.height - t.h) / 2) - C.y
      blit(out, W, H, t.bmp, t.w, t.h, ox, oy, clip)
    }
  }
  const composed = nativeImage.createFromBitmap(out, { width: W, height: H })
  return 'data:image/jpeg;base64,' + composed.toJPEG(92).toString('base64')
}

// One display only, sized to it (the first version; kept for reference).
function composeWallpaper(d) {
  const r = physRect(d)
  return paint(r, [r])
}

// ★ What the apps use: ONE texture covering every display, so the glass can
// sample it at the window's physical position relative to virtualRect()'s
// origin wherever the window is — on the secondary screen, mid-drag across
// screens, or straddling two of them (each half shows its own screen's
// wallpaper). Moving between screens then needs no refresh at all.
// Returns { dataURL, rect } — rect is the virtual desktop in physical px.
function composeVirtual() {
  const all = screen.getAllDisplays().map(physRect)
  const V = unionRect(all)
  return { dataURL: paint(V, all), rect: V }
}

// Fingerprint for the whole-desktop texture: wallpaper + every display rect.
// Deliberately independent of where OUR window is.
function virtualKey() {
  const p = wallpaperPath()
  let st = ''
  if (p) { try { const s = fs.statSync(p); st = s.size + ':' + s.mtimeMs } catch {} }
  return [p, st, wallpaperStyle(), bgColor().join(','),
          JSON.stringify(screen.getAllDisplays().map(physRect))].join('|')
}

// Window → its position in the whole-desktop texture, physical px.
// `b` is a DIP rect (getBounds / getContentBounds) of BrowserWindow `w`.
function winPosInVirtual(w, b) {
  let p
  try { p = screen.dipToScreenRect(w, b) } catch {}
  if (!p || !(p.width > 0)) {
    const sf = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 }).scaleFactor || 1
    p = { x: Math.round(b.x * sf), y: Math.round(b.y * sf) }
  }
  const V = virtualRect()
  return { winPos: [Math.round(p.x - V.x), Math.round(p.y - V.y)], size: [V.width, V.height] }
}

// ★★ What main.js should call: composeVirtual() behind a two-level cache keyed
// by virtualKey(). Composing is 200-300 ms of main-thread work (decode + resize
// at physical resolution + JPEG encode), and every launch / renderer reload
// used to pay it while the glass sat on its flat no-background fallback — the
// "flash of solid colour" on open. Now:
//   memory — repeat sends inside one process (reload, context restore, display
//            event that changed nothing) cost nothing;
//   disk   — %LOCALAPPDATA%\glass-wallpaper, SHARED by every glass app (Claude
//            Code, 笔记收纳, 文件管理器, 工具箱): whichever composes first pays,
//            the others just read a JPEG. Only a changed wallpaper / display
//            layout (= a changed key) composes again.
// Returns { dataURL, rect, key }. Throws only if composing itself throws.
const crypto = require('crypto')
const CACHE_DIR = path.join(process.env.LOCALAPPDATA || require('os').tmpdir(), 'glass-wallpaper')
const CACHE_META = path.join(CACHE_DIR, 'virtual.json')
let memCache = null

function getVirtual() {
  const key = virtualKey()
  if (memCache && memCache.key === key) return memCache
  try {
    const meta = JSON.parse(fs.readFileSync(CACHE_META, 'utf8'))
    if (meta && meta.key === key && meta.file && meta.rect) {
      const jpg = fs.readFileSync(path.join(CACHE_DIR, meta.file))
      if (jpg.length > 1000) {
        memCache = { key, rect: meta.rect, dataURL: 'data:image/jpeg;base64,' + jpg.toString('base64') }
        return memCache
      }
    }
  } catch {}
  const v = composeVirtual()
  memCache = { key, rect: v.rect, dataURL: v.dataURL }
  writeCache(memCache)
  return memCache
}

// Image first, then the pointer to it, each via tmp + rename, so a reader in
// another app never sees a half-written file: the json only ever names a file
// that is already complete, and files are named by key so one never changes
// under its name. Stale images are swept afterwards; a reader that loses that
// race just falls back to composing.
function writeCache(c) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    const file = 'virtual-' + crypto.createHash('sha1').update(c.key).digest('hex').slice(0, 16) + '.jpg'
    const tmpTag = '.' + process.pid + '.tmp'
    const jpgPath = path.join(CACHE_DIR, file)
    fs.writeFileSync(jpgPath + tmpTag, Buffer.from(c.dataURL.slice(c.dataURL.indexOf(',') + 1), 'base64'))
    fs.renameSync(jpgPath + tmpTag, jpgPath)
    fs.writeFileSync(CACHE_META + tmpTag, JSON.stringify({ key: c.key, file, rect: c.rect }))
    fs.renameSync(CACHE_META + tmpTag, CACHE_META)
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (f !== file && /^virtual-[0-9a-f]+\.jpg$/.test(f)) { try { fs.unlinkSync(path.join(CACHE_DIR, f)) } catch {} }
    }
  } catch (e) {
    console.error('[wallpaper] cache write failed:', e.message)
  }
}

module.exports = { composeWallpaper, composeVirtual, getVirtual, virtualKey, virtualRect, winPosInVirtual,
                   wallpaperKey, wallpaperPath, wallpaperStyle }
