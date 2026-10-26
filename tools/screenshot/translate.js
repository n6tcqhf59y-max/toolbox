// 截图翻译：一张截图 → 识别里面的英文 → 按段落合并 → 翻成中文。
// 识别复用选字翻译的常驻 OCR 进程（select-translate/ocr.js，同一个模块实例、同一个进程），
// 合并段落复用屏幕翻译的 layout.js，翻译用必应网页版（screen-translate/translator.js），缓存单独一份。
//
// 识别为了提高命中率做了几件事（都是拿终端、深色界面截图实测出来的）：
//   · 只用英文引擎的结果。选字翻译那套"带汉字的行信中文引擎"在这里会坏事：中文引擎常把英文
//     读成夹着汉字的乱码（"Continue № ]、哺ay"），合并时反而把英文引擎认对的行丢掉。
//   · 四周补一圈边：字贴着截图边缘时，Windows OCR 会丢首字母（"Choose" → "hoose"）。
//   · 按像素复制放大（小图 3 倍、中图 2 倍）：十几像素高的字放大后才认得全。不用 resize 的平滑插值——
//     终端点阵字被插值糊掉后 "MAS" 会读成 "IIAS"、"Anyway" 读成乱码。
//   · 原图、灰度反相、按背景主色二值化各跑一遍，同一行几遍都有时留乱词少的那个；只有一遍认出来的行
//     也收下（红底白字的 "==== ERROR ====" 只有二值化那遍认得出）。
//
// translateImage(image) → { width, height, blocks: [{ text, zh, x, y, w, h, lh, pitch, mid0, n }] }
//   lh = 原文字号估计，pitch = 行距，mid0 = 第一行中线（见 layout.js lineMetrics）
//   坐标是 image 的像素；没有英文时 blocks 为空。

const path = require('path')
const { app } = require('electron')
const ocr = require('../select-translate/ocr')
const { groupLines } = require('../screen-translate/layout')
const { Translator } = require('../screen-translate/translator')

let tr = null
let log = () => {}
function setLog(f) { log = f; ocr.setLog(f) }

function translator() {
  if (!tr) tr = new Translator({ cacheFile: path.join(app.getPath('userData'), 'screenshot-translate.json'), log, to: 'zh-Hans' })
  return tr
}

const PAD = 24

// 整张图里最多的颜色 ≈ 底色。不能只看角上或四条边：截图常带上窗口边框、白色标题栏，
// 拿它们当底色去补边，等于在字旁边画一圈亮框，紧挨着的首字母就认不出来（"Choose" → "hoose"）
function bgColor(b, w, h) {
  const count = new Map()
  const sx = Math.max(1, Math.floor(w / 200)), sy = Math.max(1, Math.floor(h / 200))
  let best = null
  for (let y = 0; y < h; y += sy) for (let x = 0; x < w; x += sx) {
    const i = (y * w + x) * 4, key = (b[i] >> 3) << 10 | (b[i + 1] >> 3) << 5 | b[i + 2] >> 3
    let e = count.get(key)
    if (e) e.n++; else count.set(key, e = { n: 1, i })
    if (!best || e.n > best.n) best = e
  }
  return [b[best.i], b[best.i + 1], b[best.i + 2]]
}

// 按"附近的背景主色"二值化：每 16px 一格，统计周围 3×3 格的颜色，占比 ≥ 22% 的都算背景；
// 像素离最近的背景色够远 = 字（黑），否则白。红底白字、黑底绿字、白底灰字全变成白纸黑字。
// 不用"和周围平均色比"的普通自适应阈值：平均色在红块、标题栏边缘是混色，会糊出大片黑块吃掉旁边的字。
function binarize(b, w, h) {
  const TILE = 16, SHARE = 0.22, T = 90
  const tw = Math.ceil(w / TILE), th = Math.ceil(h / TILE)
  const hist = []
  for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
    const m = new Map()
    for (let y = ty * TILE; y < Math.min(h, ty * TILE + TILE); y++) {
      for (let x = tx * TILE; x < Math.min(w, tx * TILE + TILE); x++) {
        const i = (y * w + x) * 4, k = (b[i] >> 4) << 8 | (b[i + 1] >> 4) << 4 | b[i + 2] >> 4
        const e = m.get(k)
        if (e) { e.n++; e.r += b[i]; e.g += b[i + 1]; e.b += b[i + 2] } else m.set(k, { n: 1, r: b[i], g: b[i + 1], b: b[i + 2] })
      }
    }
    hist.push(m)
  }
  const bgs = []
  for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
    const m = new Map()
    let tot = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = tx + dx, y = ty + dy
      if (x < 0 || y < 0 || x >= tw || y >= th) continue
      for (const [k, e] of hist[y * tw + x]) {
        tot += e.n
        const o = m.get(k)
        if (o) { o.n += e.n; o.r += e.r; o.g += e.g; o.b += e.b } else m.set(k, { ...e })
      }
    }
    let list = [], best = null
    for (const e of m.values()) {
      if (e.n >= tot * SHARE) list.push([e.r / e.n, e.g / e.n, e.b / e.n])
      if (!best || e.n > best.n) best = e
    }
    if (!list.length) list = [[best.r / best.n, best.g / best.n, best.b / best.n]]
    bgs.push(list)
  }
  const out = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, list = bgs[((y / TILE) | 0) * tw + ((x / TILE) | 0)]
    let d = 1e9
    for (const c of list) d = Math.min(d, Math.abs(b[i] - c[0]) + Math.abs(b[i + 1] - c[1]) + Math.abs(b[i + 2] - c[2]))
    out[i] = out[i + 1] = out[i + 2] = d > T ? 0 : 255
    out[i + 3] = 255
  }
  return out
}

// 贴着截图边缘 3px 以内、大半和底色不一样的整行/整列 = 框进来的窗口边框，涂成底色。
// 留着它，OCR 会把这根竖条当成笔画粘到旁边的首字母上（"Choose" → "hoose"）
function wipeBorders(b, w, h, c) {
  const off = (i) => Math.abs(b[i] - c[0]) + Math.abs(b[i + 1] - c[1]) + Math.abs(b[i + 2] - c[2]) > 60
  const paint = (i) => { b[i] = c[0]; b[i + 1] = c[1]; b[i + 2] = c[2] }
  const line = (n, at) => {
    let k = 0
    for (let j = 0; j < n; j++) if (off(at(j))) k++
    if (k < n * 0.6) return false
    for (let j = 0; j < n; j++) paint(at(j))
    return true
  }
  for (let d = 0; d < 3; d++) if (!line(h, (y) => (y * w + d) * 4)) break
  for (let d = 0; d < 3; d++) if (!line(h, (y) => (y * w + w - 1 - d) * 4)) break
  for (let d = 0; d < 3; d++) if (!line(w, (x) => (d * w + x) * 4)) break
  for (let d = 0; d < 3; d++) if (!line(w, (x) => ((h - 1 - d) * w + x) * 4)) break
}

// 去掉边框条 + 按 mode 处理（'plain' 原样 / 'invert' 灰度反相 / 'binary' 二值化）+ 按像素复制放大 up 倍
// + 用底色补边，返回给 OCR 的图
function prep(image, up, mode) {
  const { width: w, height: h } = image.getSize()
  let b = Buffer.from(image.toBitmap())
  const W = w * up + PAD * 2, H = h * up + PAD * 2
  const out = Buffer.alloc(W * H * 4)
  let c = bgColor(b, w, h)
  if (w > 8 && h > 8) wipeBorders(b, w, h, c)
  if (mode === 'binary') { b = binarize(b, w, h); c = [255, 255, 255] }
  const invert = mode === 'invert'
  for (let i = 0; i < out.length; i += 4) { out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = 255 }
  const row = Buffer.alloc(w * up * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) for (let k = 0; k < up; k++) b.copy(row, (x * up + k) * 4, (y * w + x) * 4, (y * w + x) * 4 + 4)
    for (let k = 0; k < up; k++) row.copy(out, ((y * up + k + PAD) * W + PAD) * 4)
  }
  if (invert) {
    for (let i = 0; i < out.length; i += 4) {
      const g = 255 - (out[i] * 0.114 + out[i + 1] * 0.587 + out[i + 2] * 0.299)
      out[i] = out[i + 1] = out[i + 2] = g
    }
  }
  return { width: W, height: H, bitmap: out }
}

// 一行识别得像不像话：像单词的 +1，字母里夹数字符号的乱码 -2，纯符号/数字不算
const WORD = /^[[(<"'“]*[A-Za-z]+(['’-][A-Za-z]+)*[\])>"'”.,:;!?]*$/
function score(words) {
  let n = 0
  for (const w of words) if (/[A-Za-z]/.test(w.s)) n += WORD.test(w.s) ? 1 : -2
  return n
}
// 只在反相 / 二值化那遍出现的行要求更严：每个词都得是干净的单词（不带连字符、撇号）。
// 二值化会把标题栏的抗锯齿小字读成 "Mie-romft Script" 这种形似单词的乱码
const CLEAN = /^[[(<"'“=*#-]*[A-Za-z]+[\])>"'”.,:;!?=*#-]*$/
const clean = (words) => words.every((w) => !/[A-Za-z]/.test(w.s) || CLEAN.test(w.s))

function bbox(words) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9
  for (const w of words) { x0 = Math.min(x0, w.x); y0 = Math.min(y0, w.y); x1 = Math.max(x1, w.x + w.w); y1 = Math.max(y1, w.y + w.h) }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}
function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

// → [{ s, x, y, w, h, score }]，坐标换回原图像素
async function recognizeEnglish(image) {
  const { width, height } = image.getSize()
  // 放大后控制在 600 万像素左右，再大 OCR 就慢了；整屏截图基本不放大
  const up = width * height <= 660000 ? 3 : width * height <= 1500000 ? 2 : 1
  // 二值化那遍小图再多放大一倍：终端点阵字 "ERROR" 3 倍时读成 "EFROR"，4 倍才对
  const upBin = up === 3 && width * height <= 600000 ? 4 : up
  const passes = []
  for (const mode of ['plain', 'invert', 'binary']) {
    const k = mode === 'binary' ? upBin : up
    const p = prep(image, k, mode)
    const r = await ocr.recognizeRaw({ getSize: () => ({ width: p.width, height: p.height }), toBitmap: () => p.bitmap })
    // 没有英文引擎（没装英文 OCR 包）时退回系统默认语言那一路
    const eng = r.res.find((e) => e.lang === 'en') || r.res.find((e) => e.lang === 'profile') || { lines: [] }
    passes.push(eng.lines.map((l) => {
      const words = l.words.map((w) => ({ s: w.s, x: (w.x - PAD) / k, y: (w.y - PAD) / k, w: w.w / k, h: w.h / k }))
      return { s: ocr.joinWords(words), ...bbox(words), ws: words.map((w) => ({ s: w.s, x: w.x, w: w.w })), score: score(words), clean: clean(words) }
    }))
  }
  const kept = [...passes[0]]
  for (const pass of passes.slice(1)) {
    for (const l of pass) {
      const i = kept.findIndex((k) => overlap(k, l) > 0.4 * Math.min(k.w * k.h, l.w * l.h))
      if (i < 0) { if (l.clean) kept.push(l) }
      else if (l.score > kept[i].score) kept[i] = l
    }
  }
  return { lines: kept, up }
}

// layout.js 会在词间空隙大的地方把一行切开（导航栏各项分开翻）。但 OCR 漏认一个词时也会留下大空隙，
// 所以回原图看空隙里有没有笔画：和空隙区域亮度中位数差 50 以上的像素超过 3% 就算有字，标 inkBefore 不让切。
function markInkGaps(image, lines) {
  const { width: W, height: H } = image.getSize()
  const b = image.toBitmap()
  const lum = (i) => b[i] * 0.114 + b[i + 1] * 0.587 + b[i + 2] * 0.299
  for (const l of lines) {
    if (!l.ws) continue
    const y0 = Math.max(0, Math.floor(l.y)), y1 = Math.min(H - 1, Math.ceil(l.y + l.h))
    for (let k = 1; k < l.ws.length; k++) {
      const p = l.ws[k - 1], w = l.ws[k]
      const x0 = Math.max(0, Math.ceil(p.x + p.w) + 1), x1 = Math.min(W - 1, Math.floor(w.x) - 1)
      if (x1 - x0 < 3 || y1 <= y0) continue
      const v = []
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) v.push(lum((y * W + x) * 4))
      const sorted = Float32Array.from(v).sort(), med = sorted[sorted.length >> 1]
      const ink = v.filter((x) => Math.abs(x - med) > 50).length
      if (ink > v.length * 0.03) w.inkBefore = true
    }
  }
}

async function translateImage(image) {
  const { width, height } = image.getSize()
  const t0 = Date.now()
  const { lines, up } = await recognizeEnglish(image)
  markInkGaps(image, lines)
  const blocks = groupLines(lines)
  const t1 = Date.now()
  const t = translator()
  await Promise.all(blocks.map(async (b) => {
    try { b.zh = await t.translate(b.text) } catch (e) { b.zh = null; b.err = e.message }
  }))
  const ok = blocks.filter((b) => b.zh && b.zh.trim() && b.zh.trim() !== b.text.trim())
  log(`截图翻译：${width}x${height}${up > 1 ? `（放大×${up}）` : ''} 识别 ${lines.length} 行 ${t1 - t0}ms → ${blocks.length} 段，翻译 ${Date.now() - t1}ms，成功 ${ok.length}`)
  if (blocks.length && !ok.length && blocks.some((b) => b.err)) throw new Error(blocks.find((b) => b.err).err)
  return { width, height, blocks: ok.map(({ text, zh, x, y, w, h, lh, pitch, mid0, n }) => ({ text, zh, x, y, w, h, lh, pitch, mid0, n })) }
}

function flush() { if (tr) tr.flushCacheNow() }

module.exports = { translateImage, setLog, flush }
