// PaddleOCR（PP-OCRv4 移动版，RapidOCR 导出的 ONNX）在 Node 里直接跑：检测 → 识别 → 每个字的位置。
// 比 Windows 自带 OCR 强得多的场景：照片/壁纸上带阴影的白字（桌面图标名）、十来像素的小字、中英混排。
//
// recognize(bgra, W, H) → { ms, lines: [{ box:{x,y,w,h}, text, score, chars:[{ s, x, w }] }] }
//   坐标是输入图的像素。chars 的 x/w 由 CTC 解码时每个字落在哪个时间步推出来，划选能精确到字。
//
// 前后处理照 RapidOCR 的默认配置：
//   检测 DB：BGR 顺序按 ImageNet 均值方差归一化（Paddle 的老习惯，均值是 RGB 顺序却直接套在 BGR 上），
//           概率 > 0.3 二值化，连通域平均概率 ≥ 0.5 才要，框按 unclip 1.6 外扩。
//   识别 CRNN：高 48，(v/255-0.5)/0.5，按宽高比排序 6 个一批，最窄 320。
// 屏幕上的字都是正的，不跑方向分类模型。

const fs = require('fs')
const path = require('path')

const DET_THRESH = 0.3, BOX_THRESH = 0.5, UNCLIP = 1.6
const REC_H = 48, REC_BATCH = 4   // 实测 4 比 6/8/16 都快（补齐浪费少）
const MAX_SIDE = 3840

let ort = null
let loading = null
let det = null, rec = null, keys = null

function load() {
  if (!loading) {
    loading = (async () => {
      ort = require('onnxruntime-node')
      const opt = (ep) => ({ graphOptimizationLevel: 'all', executionProviders: ep, logSeverityLevel: 3 })
      // 检测输入永远是整屏同一个尺寸，走显卡（DirectML）快一倍；识别每批宽度都不一样，显卡每次都要重新编译，反而慢，走 CPU
      const detEp = (process.env.PP_DET_EP || 'dml').split(',')
      ;[det, rec] = await Promise.all([
        ort.InferenceSession.create(path.join(__dirname, 'det.onnx'), opt(detEp))
          .catch(() => ort.InferenceSession.create(path.join(__dirname, 'det.onnx'), opt(['cpu']))),
        ort.InferenceSession.create(path.join(__dirname, 'rec.onnx'), opt(['cpu'])),
      ])
      // 0 = CTC 空白，1..n = 字典，最后一个 = 空格
      keys = ['', ...fs.readFileSync(path.join(__dirname, 'keys.txt'), 'utf8').split('\n'), ' ']
    })()
    loading.catch(() => { loading = null })
  }
  return loading
}

// ---------- 检测 ----------

function detInput(bgra, W, H) {
  const s = Math.min(1, MAX_SIDE / Math.max(W, H))
  const rw = Math.max(32, Math.round(W * s / 32) * 32), rh = Math.max(32, Math.round(H * s / 32) * 32)
  const sx = W / rw, sy = H / rh
  const n = rw * rh, data = new Float32Array(n * 3)
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225]
  for (let y = 0; y < rh; y++) {
    const oy = Math.min(H - 1, Math.floor((y + 0.5) * sy))
    for (let x = 0; x < rw; x++) {
      const ox = Math.min(W - 1, Math.floor((x + 0.5) * sx))
      const i = (oy * W + ox) * 4, o = y * rw + x
      for (let c = 0; c < 3; c++) data[c * n + o] = (bgra[i + c] / 255 - mean[c]) / std[c]
    }
  }
  return { tensor: new ort.Tensor('float32', data, [1, 3, rh, rw]), rw, rh, sx, sy }
}

// 连通域 → 框。同一个连通域里如果有"一整段竖着都很淡"的列（两块字之间的空隙，比如桌面上并排的两个图标名
// 被检测连成了一条），在那里切开
function detBoxes(prob, rw, rh) {
  const lab = new Int32Array(rw * rh)
  const stack = new Int32Array(rw * rh)
  const boxes = []
  let id = 0
  for (let start = 0; start < rw * rh; start++) {
    if (lab[start] || prob[start] <= DET_THRESH) continue
    id++
    let sp = 0, x0 = rw, y0 = rh, x1 = -1, y1 = -1, sum = 0, cnt = 0
    stack[sp++] = start; lab[start] = id
    while (sp) {
      const p = stack[--sp], x = p % rw, y = (p / rw) | 0
      sum += prob[p]; cnt++
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
      if (x > 0 && !lab[p - 1] && prob[p - 1] > DET_THRESH) { lab[p - 1] = id; stack[sp++] = p - 1 }
      if (x < rw - 1 && !lab[p + 1] && prob[p + 1] > DET_THRESH) { lab[p + 1] = id; stack[sp++] = p + 1 }
      if (y > 0 && !lab[p - rw] && prob[p - rw] > DET_THRESH) { lab[p - rw] = id; stack[sp++] = p - rw }
      if (y < rh - 1 && !lab[p + rw] && prob[p + rw] > DET_THRESH) { lab[p + rw] = id; stack[sp++] = p + rw }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1
    if (Math.min(w, h) < 3 || sum / cnt < BOX_THRESH) continue
    for (const seg of splitColumns(prob, lab, id, rw, x0, y0, x1, y1)) boxes.push(seg)
  }
  return boxes
}

// 每列在这个连通域里的最大概率；连续 ≥ 0.6 倍行高的列都低于 0.6 = 空隙
function splitColumns(prob, lab, id, rw, x0, y0, x1, y1) {
  const h = y1 - y0 + 1, w = x1 - x0 + 1
  const col = new Float32Array(w), has = new Uint8Array(w)
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const p = y * rw + x
    if (lab[p] !== id) continue
    has[x - x0] = 1
    if (prob[p] > col[x - x0]) col[x - x0] = prob[p]
  }
  const minGap = Math.max(3, h * 0.6)
  const segs = []
  let s = 0, x = 0
  while (x < w) {
    if (col[x] < 0.6) {
      let e = x
      while (e < w && col[e] < 0.6) e++
      if (e - x >= minGap && x > s && e < w) { segs.push([s, x - 1]); s = e }
      x = e
    } else x++
  }
  segs.push([s, w - 1])
  const out = []
  for (const [a, b] of segs) {
    // 切出来的段重新收紧上下边
    let sy0 = y1, sy1 = y0
    for (let y = y0; y <= y1; y++) for (let xx = x0 + a; xx <= x0 + b; xx++) {
      if (lab[y * rw + xx] === id) { if (y < sy0) sy0 = y; if (y > sy1) sy1 = y; break }
    }
    const bw = b - a + 1, bh = sy1 - sy0 + 1
    if (bw < 3 || bh < 3) continue
    // unclip：按面积/周长外扩（DB 预测的是缩小过的字芯）
    const d = (bw * bh * UNCLIP) / (2 * (bw + bh))
    out.push({ x: x0 + a - d, y: sy0 - d, w: bw + 2 * d, h: bh + 2 * d })
  }
  return out
}

// ---------- 识别 ----------

function cropResize(bgra, W, H, b, rw, out, imgW, base) {
  // 双线性把 b 这块缩放到 rw × REC_H，写进 out 的第 base 个样本（[3, 48, imgW]，BGR）
  const plane = REC_H * imgW
  for (let y = 0; y < REC_H; y++) {
    const fy = b.y + (y + 0.5) * b.h / REC_H - 0.5
    const y0 = Math.max(0, Math.min(H - 1, Math.floor(fy))), y1 = Math.min(H - 1, y0 + 1), ty = Math.max(0, Math.min(1, fy - y0))
    for (let x = 0; x < rw; x++) {
      const fx = b.x + (x + 0.5) * b.w / rw - 0.5
      const x0 = Math.max(0, Math.min(W - 1, Math.floor(fx))), x1 = Math.min(W - 1, x0 + 1), tx = Math.max(0, Math.min(1, fx - x0))
      const i00 = (y0 * W + x0) * 4, i01 = (y0 * W + x1) * 4, i10 = (y1 * W + x0) * 4, i11 = (y1 * W + x1) * 4
      for (let c = 0; c < 3; c++) {
        const v = (bgra[i00 + c] * (1 - tx) + bgra[i01 + c] * tx) * (1 - ty) + (bgra[i10 + c] * (1 - tx) + bgra[i11 + c] * tx) * ty
        out[base * 3 * plane + c * plane + y * imgW + x] = (v / 255 - 0.5) / 0.5
      }
    }
  }
}

async function recBatch(bgra, W, H, items) {
  // 同一批按最宽的那个补齐（已按宽高比排过序，补得不多）。RapidOCR 最窄补到 320，补的全是 0，白算
  const ratio = Math.max(...items.map((it) => it.b.w / it.b.h))
  const imgW = Math.max(32, Math.ceil(REC_H * ratio / 8) * 8)
  const data = new Float32Array(items.length * 3 * REC_H * imgW)   // 右边补 0
  items.forEach((it, k) => {
    it.rw = Math.min(imgW, Math.max(1, Math.ceil(REC_H * it.b.w / it.b.h)))
    cropResize(bgra, W, H, it.b, it.rw, data, imgW, k)
  })
  const feeds = { [rec.inputNames[0]]: new ort.Tensor('float32', data, [items.length, 3, REC_H, imgW]) }
  const r = await rec.run(feeds)
  const t = r[rec.outputNames[0]]
  const [N, T, C] = t.dims, p = t.data
  for (let k = 0; k < N; k++) {
    const it = items[k], chars = []
    let prev = 0, sc = 0
    for (let s = 0; s < T; s++) {
      let best = 0, bv = -1
      const off = (k * T + s) * C
      for (let c = 0; c < C; c++) if (p[off + c] > bv) { bv = p[off + c]; best = c }
      if (best !== 0 && best !== prev) {
        // 时间步中心 → 原图 x
        const xr = (s + 0.5) * imgW / T
        chars.push({ s: keys[best] || '', cx: it.b.x + Math.min(xr, it.rw) * it.b.w / it.rw, p: bv })
        sc += bv
      }
      prev = best
    }
    it.chars = chars
    it.score = chars.length ? sc / chars.length : 0
  }
}

// 字中心 → 每个字的左右边：相邻两字中心的中点；两头按平均字距的一半往外放，不超出框
function charSpans(it) {
  const cs = it.chars, n = cs.length, b = it.b
  if (!n) return []
  const pitch = n > 1 ? (cs[n - 1].cx - cs[0].cx) / (n - 1) : Math.min(b.w, b.h * 0.9)
  return cs.map((c, i) => {
    const l = i ? (cs[i - 1].cx + c.cx) / 2 : Math.max(b.x, c.cx - pitch / 2)
    const r = i < n - 1 ? (c.cx + cs[i + 1].cx) / 2 : Math.min(b.x + b.w, c.cx + pitch / 2)
    return { s: c.s, x: l, w: Math.max(1, r - l) }
  })
}

// 识别常把英文单词间的空格吞掉（"Claude Code" → "ClaudeCode"），字的位置又是按 8px 时间步估的，
// 从位置上看不出空隙。回到原图：这一行（几乎整行高）里，每列和底色差得多的像素数 = 笔画；
// 连续一段空白列宽度 ≥ 字高的 0.32 倍，且正好夹在两个相邻英文字母中间、它们之间又没有空格，就补一个空格。
const LATIN = /^[A-Za-z0-9]$/
function fillSpaces(bgra, W, b, chars) {
  const x0 = Math.max(0, Math.floor(b.x)), x1 = Math.min(W - 1, Math.ceil(b.x + b.w))
  const y0 = Math.floor(b.y + b.h * 0.1), y1 = Math.ceil(b.y + b.h * 0.9)   // 几乎整行高：只看中段会把 T 的横杠切掉，"T he"
  const cw = x1 - x0 + 1
  if (cw < 8 || y1 <= y0) return chars
  const lum = (i) => bgra[i] * 0.114 + bgra[i + 1] * 0.587 + bgra[i + 2] * 0.299
  const hist = new Uint32Array(256)
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) hist[lum((y * W + x) * 4) | 0]++
  // 底色 = 亮度中位数（一行里笔画像素是少数）
  let half = ((y1 - y0 + 1) * cw) / 2, bg = 0
  for (let acc = 0; bg < 255 && (acc += hist[bg]) < half; bg++);
  const ink = new Uint16Array(cw)
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (Math.abs(lum((y * W + x) * 4) - bg) > 40) ink[x - x0]++
  const minGap = Math.max(3, Math.round((b.h / 1.6) * 0.32))
  const runs = []
  for (let x = 0; x < cw;) {
    if (ink[x]) { x++; continue }
    let e = x
    while (e < cw && !ink[e]) e++
    if (e - x >= minGap) runs.push([x0 + x, x0 + e])
    x = e
  }
  if (!runs.length) return chars
  const out = []
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i], n = chars[i + 1]
    out.push(c)
    if (!n || !LATIN.test(c.s) || !LATIN.test(n.s)) continue
    if (/\d/.test(c.s) && /\d/.test(n.s)) continue   // 数字之间不补：1 很窄、两边空白宽，"2011" 会被拆成 "201 1"
    const m1 = c.x + c.w / 2, m2 = n.x + n.w / 2
    const r = runs.find(([s, e]) => s >= m1 - 2 && e <= m2 + 2)
    if (r) out.push({ s: ' ', x: r[0], w: r[1] - r[0] })
  }
  return out
}

async function recognize(bgra, W, H) {
  await load()
  const t0 = Date.now()
  const inp = detInput(bgra, W, H)
  const dr = await det.run({ [det.inputNames[0]]: inp.tensor })
  const prob = dr[det.outputNames[0]].data
  const boxes = detBoxes(prob, inp.rw, inp.rh).map((b) => {
    const x = Math.max(0, b.x * inp.sx), y = Math.max(0, b.y * inp.sy)
    return { x, y, w: Math.min(W, (b.x + b.w) * inp.sx) - x, h: Math.min(H, (b.y + b.h) * inp.sy) - y }
  }).filter((b) => b.w >= 4 && b.h >= 4)
  const tDet = Date.now() - t0

  // 竖排的窄条（高 > 宽 1.5 倍）多半是图标/装饰，识别也读不对，跳过
  const items = boxes.filter((b) => b.w >= b.h * 0.67).map((b) => ({ b }))
  items.sort((a, b) => a.b.w / a.b.h - b.b.w / b.b.h)
  for (let i = 0; i < items.length; i += REC_BATCH) await recBatch(bgra, W, H, items.slice(i, i + REC_BATCH))

  const lines = []
  for (const it of items) {
    if (!it.chars.length || it.score < 0.5) continue
    const chars = fillSpaces(bgra, W, it.b, charSpans(it))
    const text = chars.map((c) => c.s).join('').trim()
    if (!text) continue
    lines.push({ box: { x: it.b.x, y: it.b.y, w: it.b.w, h: it.b.h }, text, score: it.score, chars })
  }
  return { ms: Date.now() - t0, detMs: tDet, lines }
}

// 预热：显卡第一次跑某个输入尺寸要编译着色器（整屏约 1 秒），启动时拿屏幕尺寸的空白图先跑一遍
async function warm(W, H) {
  await load()
  const buf = Buffer.alloc(W * H * 4, 255)
  await recognize(buf, W, H)
}

module.exports = { load, warm, recognize }
