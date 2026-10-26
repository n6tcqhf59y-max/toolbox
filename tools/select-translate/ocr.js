// 常驻 OCR 进程（ocr-image.ps1）的管理 + 中英两路结果合并成"行 → 词"。
//
// 合并规则：含汉字的行用中文引擎的结果（中文引擎一个字一个框，划选能精确到字）；
// 其余行用英文引擎的结果。英文引擎的行如果和已采用的中文行大面积重叠，视为同一行丢掉。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const readline = require('readline')

const CJK = /[⺀-鿿豈-﫿　-〿＀-￯]/

let proc = null, readyP = null, seq = 1
const waiting = new Map() // req -> { resolve, reject, timer }
let log = () => {}

function setLog(f) { log = f }

function start() {
  if (readyP) return readyP
  readyP = new Promise((resolve, reject) => {
    proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ocr-image.ps1')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    proc.stdin.setDefaultEncoding('utf8')
    let stderr = ''
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000) })
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let m
      try { m = JSON.parse(line) } catch { return }
      if (m.t === 'ready') { log('OCR 就绪: ' + m.langs.join(', ')); resolve() }
      else if (m.t === 'ocr' || m.t === 'err') {
        const w = waiting.get(m.req)
        if (!w) { if (m.t === 'err') reject(new Error(m.msg)); return }
        waiting.delete(m.req); clearTimeout(w.timer)
        if (m.t === 'ocr') w.resolve(m); else w.reject(new Error(m.msg))
      }
    })
    proc.on('exit', (code) => {
      log(`OCR 进程退出 code=${code} ${stderr.trim()}`)
      proc = null; readyP = null
      reject(new Error('OCR 进程启动失败'))
      for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error('OCR 进程退出了')) }
      waiting.clear()
    })
  })
  readyP.catch(() => {})
  return readyP
}

// image：nativeImage（物理像素）。返回 { ms, lines:[{ lang, box, words:[{s,x,y,w,h}] }] }，坐标仍是物理像素。
async function recognize(image) {
  const m = await recognizeRaw(image)
  return { ms: m.ms, lines: merge(m.res) }
}

// 不合并，原样返回各引擎的结果 { ms, res:[{ lang, lines:[{ s, words }] }] }（截图翻译只要英文引擎那一路）
async function recognizeRaw(image) {
  await start()
  const { width: W, height: H } = image.getSize()
  const req = seq++
  // 文件名带 req：截图翻译和选字翻译共用这个进程，可能同时有两个请求
  const file = path.join(os.tmpdir(), `toolbox-ocr-${process.pid}-${req}.raw`)
  await fs.promises.writeFile(file, image.toBitmap())
  try {
    const m = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(req); reject(new Error('文字识别超时')) }, 15000)
      waiting.set(req, { resolve, reject, timer })
      proc.stdin.write(`ocr ${req} ${W} ${H} ${file}\n`)
    })
    return { ms: m.ms, res: m.res }
  } finally {
    fs.promises.unlink(file).catch(() => {}) // 整屏截图，识别完就删，别留在临时目录
  }
}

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

function merge(res) {
  const byLang = (l) => (res.find((r) => r.lang === l) || { lines: [] }).lines
  const kept = []
  for (const l of byLang('zh')) if (l.words.some((w) => CJK.test(w.s))) kept.push({ lang: 'zh', words: l.words, box: bbox(l.words) })
  const others = res.filter((r) => r.lang !== 'zh').flatMap((r) => r.lines)
  for (const l of others) {
    const b = bbox(l.words)
    if (kept.some((k) => overlap(k.box, b) > 0.4 * b.w * b.h)) continue
    kept.push({ lang: 'en', words: l.words, box: b })
  }
  // 阅读顺序：先按行中线分带（同一带内高度一半以内算同一行），带内从左到右
  kept.sort((a, b) => (a.box.y + a.box.h / 2) - (b.box.y + b.box.h / 2))
  const rows = []
  for (const l of kept) {
    const cy = l.box.y + l.box.h / 2
    const row = rows.find((r) => Math.abs(r.cy - cy) < Math.min(r.h, l.box.h) / 2)
    if (row) row.items.push(l); else rows.push({ cy, h: l.box.h, items: [l] })
  }
  return rows.flatMap((r) => r.items.sort((a, b) => a.box.x - b.box.x))
}

// 词拼成句：两边都不是汉字才补空格（中文引擎会把每个字分开）
function joinWords(words) {
  let out = ''
  for (const w of words) {
    const s = w.s || w
    if (out && !CJK.test(out[out.length - 1]) && !CJK.test(s[0])) out += ' '
    out += s
  }
  return out
}

function stop() {
  if (proc) { try { proc.stdin.write('quit\n') } catch {} ; const p = proc; setTimeout(() => { try { p.kill() } catch {} }, 1000) }
  proc = null; readyP = null
}

module.exports = { start, recognizeRaw, recognize, stop, setLog, joinWords, CJK }
