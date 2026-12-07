// 实时字幕：听电脑正在播放的声音，在屏幕下方一句一句显示双语字幕：上面英文、下面中文。
// 不管原声是英文、中文还是中英混说，都出这两行：
//   · 英文原声：英文 = 原文（说完后换成补了标点/大小写的版本），中文 = 翻译
//   · 中文原声：英文 = 翻译，中文 = 原文
//   · 中英混说：两行都是翻译（"我们的meeting改到3点" → Our meeting… / 我们的会议改到3点）
//
// 识别：Windows 自带的「实时辅助字幕」(LiveCaptions.exe，离线、免费)。captions-worker.ps1 把它启动起来、
//       把它的窗口藏到屏幕外，用 UI Automation 每 150ms 读一次字幕全文，变了就输出一行 JSON。
//       它的「简体中文」模式能识别中英混说，纯英文也能识别，只是英文不带标点。
// 翻译：复用 screen-translate/translator.js（必应网页翻译），两个实例：
//       →中 from 'en'（自动检测会把混杂句判成中文、原样返回）  缓存 userData/live-caption-zh.json
//       →英 from 'zh-Hans'                                    缓存 userData/live-caption-en.json
// 显示：overlay.html，屏幕下方居中的玻璃字幕条，一次只有一句，点击穿透、不抢焦点。
//       鼠标移到字幕条上右上角出现 ×（只有 × 本身接鼠标，其余照样穿透），点了 = 关掉这个工具。
//
// 断句：实时字幕给的是"滚动的全文"。记住已经显示完的部分（committed），只看它后面新说的这段：
//   · 遇到句末标点 → 前面那句结束
//   · 停顿 PAUSE_MS 没有新字 → 这句结束并切断（英文没标点时主要靠这个；停顿后再说算新的一句）
//   · 太长（中文 > MAX_CJK 字 / 英文 > MAX_WORDS 词）→ 在逗号/空格处切开
//   · 中文后面接了一长串英文（≥ SWITCH_WORDS 词）→ 在切换处切开
// 正在说的这句边说边翻（每路翻译在飞时只记最新的，回来再翻最新的）；一句结束后保持显示，直到下一句开口。

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const readline = require('readline')
const { BrowserWindow, screen, ipcMain } = require('electron')
const { Translator } = require('../screen-translate/translator')
const { excludeFromCapture } = require('../_lib/win32')

const WORKER = path.join(__dirname, 'captions-worker.ps1')
const SILENCE_MS = 6000      // 这么久没新字幕，字幕条淡出
const PAUSE_MS = 1300        // 停顿这么久算一句说完（实时字幕吐英文时自己会顿近 1 秒，再短会把一句切两半）
const HOLD_MS = 1500         // 一句说完后至少显示这么久，下一句再换上
const HOLD_AFTER_TR_MS = 1200 // 整句译文到了之后至少再显示这么久
const MAX_CJK = 38           // 一句最多这么多个汉字
const MAX_WORDS = 14         // 一句最多这么多个英文词（中文模式下英文不带标点，主要靠它和停顿断句）
const SWITCH_WORDS = 5       // 中文后面接了这么多个英文词，算换了一句

let ctx = null
let on = false
let worker = null
let stopFlag = null
let overlay = null
let overlayReady = false
let toZh = null              // →中文
let toEn = null              // →英文
let lang = ''                // 实时字幕当前的识别语言（从"已准备好在 xx 中显示"里取）
let state = null             // { cur: { id, src, en, enFor, zh, zhFor, done }, note }   src = 识别原文；xxFor = 这条译文对应的原文
let committed = ''           // 已经显示完的那部分全文（用它的结尾在新全文里定位"新说的这段"）
let lastFull = ''
let sentId = 0
let pauseTimer = null
let holdUntil = 0
let holdTimer = null
let pending = null           // 排队等上一句挂够时间的下一句 { text, done }
// 每路翻译"正在说"的请求：最多 2 个在飞、错开 350ms
const lanes = { zh: { wanted: '', inflight: 0, last: 0, timer: null }, en: { wanted: '', inflight: 0, last: 0, timer: null } }
let silenceTimer = null

const log = (s) => ctx && ctx.log(s)
const hasCJK = (s) => /[一-鿿]/.test(s)

// ---------- 字幕条窗口 ----------
function createOverlay() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const wa = d.workArea
  const W = Math.min(1500, Math.round(wa.width * 0.86)), H = 260
  const b = { x: Math.round(wa.x + (wa.width - W) / 2), y: wa.y + wa.height - H - 24, width: W, height: H }
  overlay = new BrowserWindow({
    ...b, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), contextIsolation: true, backgroundThrottling: false },
  })
  overlay.setAlwaysOnTop(true, 'screen-saver')
  // forward：穿透的同时把 mousemove 转给页面，页面据此判断鼠标在不在字幕条 / × 上
  overlay.setIgnoreMouseEvents(true, { forward: true })
  overlayReady = false
  overlay.webContents.once('did-finish-load', () => {
    overlayReady = true
    overlay.showInactive(); overlay.setBounds(b)
    excludeFromCapture(overlay)   // 截图 / 录屏别把字幕条拍进去；show 后系统会重置，要重设
    push()
  })
  overlay.on('show', () => { if (overlay && !overlay.isDestroyed()) excludeFromCapture(overlay) })
  overlay.loadFile(path.join(__dirname, 'overlay.html'))
}

function push() {
  if (overlay && overlayReady && !overlay.isDestroyed()) overlay.webContents.send('lc-state', state)
}

function note(text) {
  state = { ...(state || {}), note: text }
  push()
}

// ---------- 识别结果 → 句子 → 翻译 ----------
const hasLatin = (s) => /[A-Za-z]{2,}/.test(s)
const cjkCount = (s) => (s.match(/[\u4e00-\u9fff]/g) || []).length
const wordCount = (s) => (s.match(/[A-Za-z][A-Za-z'’-]*/g) || []).length
// 这一路要不要翻：有英文词就要出中文；有汉字就要出英文；纯英文说完后也过一遍"→英"，借它补标点和大小写
const NEED = {
  zh: (t) => hasLatin(t),
  en: (t, done) => hasCJK(t) || (done && hasLatin(t)),
}
const trOf = (l) => (l === 'zh' ? toZh : toEn)

async function translate(l, text) {
  let v
  try { v = await trOf(l).translate(text) } catch (e) { if (e.message !== 'dropped') log('翻译失败: ' + e.message); return null }
  // 英文行里不能有汉字：拿"中→英"给不带标点的英文半句补标点时，必应偶尔反把它翻成中文，这种结果丢掉、保留原文
  if (l === 'en' && v && hasCJK(v)) return null
  return v
}

// 在新全文里找"已显示完的部分"结束在哪：用 committed 的结尾当锚点（实时字幕会从前面删旧字、
// 偶尔改最后几个字，所以锚点从长到短试）
function tailAfterCommitted(text) {
  if (!committed) return text
  for (const n of [40, 24, 12, 6]) {
    if (committed.length < n && n !== 6) continue
    const anchor = committed.slice(-Math.min(n, committed.length))
    const k = text.lastIndexOf(anchor)
    if (k >= 0) return text.slice(k + anchor.length)
  }
  // 锚点都找不到（被大段改写 / 滚走了）：只取最后一句，别把整屏旧字都当成新的
  const parts = text.split(/(?<=[。！？.!?])\s*/).filter((x) => x.trim())
  return parts.length ? parts[parts.length - 1] : ''
}

// 中文后面接了一长串英文（空格分隔的 ≥ SWITCH_WORDS 个词）→ 返回英文开始的位置，否则 -1。
// 紧贴着汉字的第一个英文词多半属于前面那句中文（"deadline是friday ok everyone…" 里的 friday）。
function switchCut(head) {
  const m = /((?:[A-Za-z][A-Za-z'’-]*\s+)+[A-Za-z][A-Za-z'’-]*\s*)$/.exec(head)
  if (!m || m.index === 0) return -1
  let start = m.index, run = m[1]
  if (cjkCount(head.slice(0, start)) < 4) return -1
  if (!/\s$/.test(head.slice(0, start))) {
    const w = /^[A-Za-z][A-Za-z'’-]*\s+/.exec(run)
    start += w[0].length; run = run.slice(w[0].length)
  }
  return wordCount(run) >= SWITCH_WORDS ? start : -1
}

// 一段新说的话里，第一句在哪结束（返回切点下标；-1 = 还没说完）
function firstCut(seg) {
  const m = /[。！？.!?；;]/.exec(seg)
  let cut = m ? m.index + 1 : -1
  // 中文后面接了一长串英文：在中文结束处切
  const k = switchCut(cut > 0 ? seg.slice(0, cut) : seg)
  if (k > 0 && (cut < 0 || k < cut)) cut = k
  const head = cut > 0 ? seg.slice(0, cut) : seg
  // 太长：在最后一个逗号 / 空格处切
  if (cjkCount(head) > MAX_CJK || wordCount(head) > MAX_WORDS) {
    const lim = Math.min(head.length, Math.max(20, Math.round(head.length * 0.8)))
    const part = head.slice(0, lim)
    const k = Math.max(part.lastIndexOf('，'), part.lastIndexOf(','), part.lastIndexOf('、'))
    const sp = part.lastIndexOf(' ')
    cut = (k > 8 ? k + 1 : sp > 8 ? sp + 1 : lim)
  }
  return cut
}

// 一句说完后至少挂 HOLD_MS；整句译文晚到的话从译文出现起再挂 HOLD_AFTER_TR_MS。
// 这期间下一句先排队（只记最新的），到点再换上 —— 不然连续说话时上一句一闪就没了。
function showSentence(text, done) {
  const c = state && state.cur
  if (c && c.done && c.src !== text && Date.now() < holdUntil) {
    pending = { text, done }
    clearTimeout(holdTimer)
    holdTimer = setTimeout(() => { holdTimer = null; const p = pending; pending = null; if (p && on) showSentence(p.text, p.done) }, holdUntil - Date.now())
    return
  }
  pending = null
  display(text, done)
  if (done) holdUntil = Math.max(holdUntil, Date.now() + HOLD_MS)
}

function display(text, done) {
  const old = state && state.cur
  const same = old && !old.done && (text.startsWith(old.src.slice(0, Math.min(8, old.src.length))) || old.src.startsWith(text))
  const cur = same ? { ...old, src: text, done } : { id: ++sentId, src: text, en: null, enFor: '', zh: null, zhFor: '', done }
  const todo = []
  for (const l of ['en', 'zh']) {
    if (!NEED[l](text, done)) { cur[l] = text; cur[l + 'For'] = text; continue }   // 原文就是这种语言
    let hit = trOf(l).peek(text)
    if (l === 'en' && hit && hasCJK(hit)) hit = hasCJK(text) ? undefined : text   // 缓存里的坏结果（同 translate() 里的说明）
    if (hit !== undefined) { cur[l] = hit; cur[l + 'For'] = text; continue }
    // 还没译文：同一句接着说就沿用上一版（别闪空）；纯英文的英文行先用原文顶着
    if (!same) cur[l] = l === 'en' && !hasCJK(text) ? text : null
    todo.push(l)
  }
  state = { cur, note: '' }
  push()
  for (const l of todo) {
    if (done) {
      // 定稿：要整句的准确译文
      translate(l, text).then((v) => {
        const c = state && state.cur
        if (!v || !c || c.id !== cur.id || c.src !== text) return
        c[l] = v; c[l + 'For'] = text; push()
        holdUntil = Math.max(holdUntil, Date.now() + HOLD_AFTER_TR_MS)
        if (pending) { clearTimeout(holdTimer); const p = pending; holdTimer = setTimeout(() => { holdTimer = null; if (pending === p) { pending = null; if (on) showSentence(p.text, p.done) } }, holdUntil - Date.now()) }
      })
    } else { lanes[l].wanted = text; pump(l) }
  }
}

function onText(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!text || text === lastFull) return
  lastFull = text
  armSilence()
  let seg = tailAfterCommitted(text).replace(/^[\s，,。.！!？?；;、]+/, '')
  // 先把已经说完的句子一句句提交掉，最后只显示最新那句
  let guard = 0, lastDone = null
  while (seg && guard++ < 20) {
    const cut = firstCut(seg)
    if (cut <= 0 || cut >= seg.length) break
    lastDone = seg.slice(0, cut).trim()
    committed = text.slice(0, text.length - seg.length + cut)
    seg = seg.slice(cut).replace(/^[\s，,。.！!？?；;、]+/, '')
  }
  // 被切掉的上一句如果正挂在屏幕上（还没定稿），先给它定稿（要整句译文、开始计保留时间）
  if (lastDone) {
    const c = state && state.cur
    if (c && !c.done && (lastDone.startsWith(c.src.slice(0, Math.min(8, c.src.length))) || c.src.startsWith(lastDone.slice(0, 8)))) showSentence(lastDone, true)
  }
  // 整段正好以句末标点结尾：这句说完了，保持显示
  if (seg && /[。！？.!?]$/.test(seg)) { committed = text; showSentence(seg, true); return }
  if (seg) {
    showSentence(seg, false)
    clearTimeout(pauseTimer)
    pauseTimer = setTimeout(() => {   // 停顿：标成说完、写入 committed 切断；之后再说的是新的一句
      // LiveCaptions 出英文时偶尔会顿约 1 秒再吐出最后一个词，硬切可能把一句拆成两句——按产品要求接受
      if (lastFull === text) { committed = text; showSentence(seg, true) }
    }, PAUSE_MS)
  } else if (lastDone) showSentence(lastDone, true)
}

function pump(l) {
  const L = lanes[l]
  if (L.inflight >= 2 || !L.wanted || !NEED[l](L.wanted, false)) return
  const text = L.wanted
  if (trOf(l).peek(text) !== undefined) return
  const wait = L.last + 350 - Date.now()
  if (wait > 0) { if (!L.timer) L.timer = setTimeout(() => { L.timer = null; pump(l) }, wait); return }
  L.inflight++
  L.last = Date.now()
  translate(l, text).then((v) => {
    L.inflight--
    // 翻一次要近 1 秒，回来时这句话通常又多说了几个词：只要回来的是当前这句的前半段、
    // 又比现在挂着的译文新，就先显示（边说边补全），再接着翻最新的
    const c = state && state.cur
    if (v && c && c.src.startsWith(text) && text.length >= (c[l + 'For'] || '').length) { c[l] = v; c[l + 'For'] = text; push() }
    if (L.wanted !== text) pump(l)
  })
}

function armSilence() {
  clearTimeout(silenceTimer)
  if (overlay && overlayReady && !overlay.isDestroyed()) overlay.webContents.send('lc-active', true)
  silenceTimer = setTimeout(() => {
    if (overlay && overlayReady && !overlay.isDestroyed()) overlay.webContents.send('lc-active', false)
  }, SILENCE_MS)
}

// ---------- 工作进程 ----------
function onWorkerLine(line) {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.type === 'text') onText(m.text)
  else if (m.type === 'ready') { log(`实时辅助字幕已就绪 launched=${m.launched}`); note('正在听电脑声音…') }
  else if (m.type === 'status') {
    const mm = /在\s*(.+?)\s*中显示/.exec(m.text || '')
    lang = mm ? mm[1] : lang
    // 中文模式能识别中英混说（纯英文也行，只是没标点）；英文模式只认英文但英文更准
    const mixed = /中文/.test(lang)
    ctx.setStatus('识别语言 ' + (lang || '未知') + (mixed ? '（中英混说都能识别）' : ''))
    note('正在听电脑声音…')
  } else if (m.type === 'error') fail(m.text)
}

function startWorker() {
  stopFlag = path.join(ctx.userData, `live-caption-stop-${process.pid}.flag`)
  try { fs.unlinkSync(stopFlag) } catch {}
  worker = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WORKER], {
    windowsHide: true, env: { ...process.env, LC_STOP_FLAG: stopFlag },
  })
  const me = worker
  worker.on('error', (e) => log('worker spawn error: ' + e.message))
  worker.stderr.on('data', (d) => log('worker stderr: ' + String(d).slice(0, 500)))
  readline.createInterface({ input: worker.stdout }).on('line', (l) => { if (worker === me) onWorkerLine(l) })
  worker.on('exit', (code) => {
    if (worker !== me) return
    worker = null
    if (on) fail(code === 2 ? '实时辅助字幕被关掉了' : `字幕识别进程退出（${code}）`)
  })
}

function stopWorker() {
  const w = worker; worker = null
  if (!w) return
  // 让它自己收尾（关掉它启动的实时辅助字幕 / 还原用户原来开着的那个），2 秒没退再强杀
  try { fs.writeFileSync(stopFlag, '1') } catch {}
  const flag = stopFlag
  setTimeout(() => {
    try { if (w.exitCode === null) w.kill() } catch {}
    try { fs.unlinkSync(flag) } catch {}
  }, 2000)
}

function fail(msg) {
  log('fail: ' + msg)
  stop()
  ctx.setStatus(msg)
  ctx.notifyState(false)
}

// ---------- 对外接口 ----------
function start() {
  if (on) return
  on = true
  if (!toZh) {
    // →中 from 'en'：自动检测会把"我们的meeting改到3点"判成中文、原样返回；指定英文源后英文词被翻、中文照留
    toZh = new Translator({ cacheFile: path.join(ctx.userData, 'live-caption-zh.json'), log, to: 'zh-Hans', from: 'en' })
    toEn = new Translator({ cacheFile: path.join(ctx.userData, 'live-caption-en.json'), log, to: 'en', from: 'zh-Hans' })
  }
  state = { note: '正在启动实时辅助字幕…' }
  for (const L of Object.values(lanes)) { clearTimeout(L.timer); Object.assign(L, { wanted: '', inflight: 0, last: 0, timer: null }) }
  lang = ''
  committed = ''; lastFull = ''; holdUntil = 0; pending = null
  createOverlay()
  startWorker()
  ctx.setStatus('正在启动识别…')
  log('started')
}

function stop() {
  if (!on) return
  on = false
  clearTimeout(silenceTimer)
  for (const L of Object.values(lanes)) { clearTimeout(L.timer); L.timer = null }
  clearTimeout(pauseTimer); pauseTimer = null
  clearTimeout(holdTimer); holdTimer = null
  stopWorker()
  if (overlay && !overlay.isDestroyed()) overlay.destroy()
  overlay = null
  state = null
  if (toZh) toZh.flushCacheNow()
  if (toEn) toEn.flushCacheNow()
  ctx.setStatus('')
  log('stopped')
}

function resetForTest() {
  on = true
  clearTimeout(silenceTimer); silenceTimer = null
  clearTimeout(pauseTimer); pauseTimer = null
  clearTimeout(holdTimer); holdTimer = null
  for (const L of Object.values(lanes)) {
    clearTimeout(L.timer); L.timer = null; L.wanted = ''; L.inflight = 0; L.last = 0
  }
  state = null
  committed = ''
  lastFull = ''
  sentId = 0
  holdUntil = 0
  pending = null
  overlay = null
  overlayReady = false
  lang = ''
  const stub = {
    peek(t) { return t },
    async translate(t) { return t },
    flushCacheNow() {},
  }
  toZh = stub
  toEn = stub
}

module.exports = {
  id: 'live-caption',
  name: '实时字幕',
  desc: '听电脑声音，在屏幕下方实时显示双语字幕（上英文、下中文）',
  icon: '💬',
  init(c) {
    ctx = c
    const fromOverlay = (e) => overlay && !overlay.isDestroyed() && e.sender === overlay.webContents
    // 鼠标在 × 上才接点击，离开就恢复穿透
    ipcMain.on('lc-interactive', (e, yes) => {
      if (!fromOverlay(e)) return
      if (yes) overlay.setIgnoreMouseEvents(false)
      else overlay.setIgnoreMouseEvents(true, { forward: true })
    })
    // 点 × = 关掉工具（卡片 / 托盘勾选跟着变）
    ipcMain.on('lc-close', (e) => {
      if (!fromOverlay(e)) return
      log('closed from overlay')
      stop()
      ctx.notifyState(false)
    })
  },
  start,
  stop,
  isOn() { return on },
  dispose() { stop() },
  _onText: onText,   // 测试用：直接喂一段"识别结果"
  _resetForTest: resetForTest,
  _getState: () => state,
  _getPending: () => pending,
}
