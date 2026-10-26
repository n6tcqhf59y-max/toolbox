// 录屏核心：ffmpeg ddagrab 抓选区 + （可选）系统声音走命名管道进同一个 ffmpeg。
// 为什么不用 gdigrab：它每帧 BitBlt(CAPTUREBLT) 抓整个桌面 DC，选区里有透明 / 分层窗口（工具箱、Claude Code 桌面版这类
// 玻璃窗口）时，这些窗口和鼠标会跟着一闪一闪。ddagrab 走 Desktop Duplication，直接拿 DWM 合成好的画面，不打扰窗口；
// WDA_EXCLUDEFROMCAPTURE 的窗口（录制红框、控制条）同样拍不到。找不到对应输出时退回 gdigrab。
// 录制期间屏幕上有两样东西，都排除出截屏，不会被录进去：
//   边框窗（点击穿透）——告诉用户录的是哪块
//   控制条（计时 + 停止）——点停止或再按一次快捷键结束
//
// startRecording({ display, rect, fps, audio, mic, outFile, crf, preset, maxSec, label, pausable, log })
//   audio = 录电脑声音，mic = 同时录麦克风（混成一路音轨），micLabel = 麦克风设备名（'' = 系统默认）
//   录麦克风时控制条背景里有跟着声音弹的声波柱
//   pausable = 控制条上多一个「暂停 / 继续」，「结束」才真正收尾。暂停 = 把当前这段 ffmpeg 正常收尾，继续 = 另起一段 ffmpeg 写新文件，
//   结束时把所有分段 `-c copy` 拼成 outFile（只录了一段就直接改名）。暂停期间声音（电脑声音 / 麦克风）照常被取走但丢掉，不进任何一段。
//   → Promise<{ done: Promise<{ ok, file, error? }>, stop(), pause(), resume(), isPaused(), hasAudio, sound: { sys, mic, micError? } }>
//   rect 是 DIP、相对 display 左上角。

const path = require('path')
const net = require('net')
const fs = require('fs')
const { spawn } = require('child_process')
const { BrowserWindow, ipcMain, screen } = require('electron')
const { findFfmpeg, ddaOutputs, resetDdaOutputs, dshowAudioDevices, matchDshow } = require('./ffmpeg')
const { startLoopback } = require('./loopback')
const { startMic } = require('./micmix')
const { excludeFromCapture } = require('./win32')

let pipeSeq = 0

// 显示器变了，ddagrab 的输出编号要重新探
let screenWired = false
function wireScreen() {
  if (screenWired) return
  screenWired = true
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, () => resetDdaOutputs())
}

// display 对应 ddagrab 的哪个输出：按物理尺寸配；尺寸相同的几块屏按从左到右、从上到下的顺序依次对应
async function ddaOutputFor(display) {
  const outs = await ddaOutputs()
  const phys = (d) => screen.dipToScreenRect(null, d.bounds)
  const me = phys(display)
  const same = (o) => o.width === me.width && o.height === me.height
  const cands = outs.filter(same)
  if (!cands.length) return null
  const peers = screen.getAllDisplays().map((d) => ({ d, p: phys(d) }))
    .filter((x) => x.p.width === me.width && x.p.height === me.height)
    .sort((a, b) => a.p.x - b.p.x || a.p.y - b.p.y)
  const k = peers.findIndex((x) => x.d.id === display.id)
  if (k < 0 || peers.length !== cands.length) return null   // 对不上就不赌，退回 gdigrab
  return { ...cands[k], x: me.x, y: me.y }
}
// 探输出要逐个开 ffmpeg（每个零点几秒），启动后在后台先探好，第一次录屏不用等
setTimeout(() => { ddaOutputs().catch(() => {}) }, 8000)
let hudWired = false
const hudStops = new Map() // webContents.id -> stop()
const hudPauses = new Map() // webContents.id -> 暂停 / 继续 切换

function wireHud() {
  if (hudWired) return
  hudWired = true
  ipcMain.on('rec-hud-stop', (e) => { const f = hudStops.get(e.sender.id); if (f) f() })
  ipcMain.on('rec-hud-pause', (e) => { const f = hudPauses.get(e.sender.id); if (f) f() })
  // 控制条拖动：按下时记住鼠标和窗口位置，主进程每 8ms 跟着鼠标挪（透明 + 不可聚焦的窗口用 -webkit-app-region 拖不稳）。
  // 控制条排除出截屏，挪到选区里面也不会被录进去。
  ipcMain.on('rec-hud-drag', (e, on) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed()) return
    clearInterval(w.__dragTimer)
    if (!on) return
    const c0 = screen.getCursorScreenPoint(), b0 = w.getBounds()
    w.__dragTimer = setInterval(() => {
      if (w.isDestroyed()) return clearInterval(w.__dragTimer)
      const c = screen.getCursorScreenPoint()
      w.setBounds({ x: b0.x + c.x - c0.x, y: b0.y + c.y - c0.y, width: b0.width, height: b0.height })
    }, 8)
  })
}

function hudWindow(bounds, file, opts = {}) {
  const w = new BrowserWindow({
    ...bounds, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, thickFrame: false, focusable: !!opts.focusable,
    webPreferences: { preload: path.join(__dirname, 'rec-hud-preload.js'), contextIsolation: true, backgroundThrottling: false },
  })
  w.setAlwaysOnTop(true, 'screen-saver')
  if (opts.clickThrough) w.setIgnoreMouseEvents(true)
  w.loadFile(path.join(__dirname, file), { query: opts.query || {} })
  w.once('ready-to-show', () => {
    excludeFromCapture(w)
    w.showInactive()
    w.setBounds(bounds)
    excludeFromCapture(w)
  })
  return w
}

async function startRecording({ display, rect, fps = 30, audio = false, mic = false, micLabel = '', outFile, crf = 23, preset = 'veryfast', maxSec = 0, label = '录屏', pausable = false, log = () => {} }) {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) throw new Error('没找到 ffmpeg。装一个：winget install Gyan.FFmpeg')
  wireHud()
  wireScreen()

  // DIP → 物理像素（gdigrab 用虚拟桌面物理坐标）；yuv420p 要求宽高是偶数
  const dip = { x: display.bounds.x + rect.x, y: display.bounds.y + rect.y, width: rect.width, height: rect.height }
  const ph = screen.dipToScreenRect(null, dip)
  const W = Math.max(2, Math.floor(ph.width / 2) * 2), H = Math.max(2, Math.floor(ph.height / 2) * 2)

  // ---- 系统声音 / 麦克风 ----
  let lb = null, pipeServer = null, pipeSock = null, pipeName = null
  let paused = false   // onChunk 要看；暂停相关的其它状态在下面
  const sound = { sys: false, mic: false }
  let ctlWin = null // 控制条，录麦克风时把音量推给它（窗口在下面才建）
  let micSrc = null, micStopping = false   // dshow 麦克风（micmix.js），在 Node 里混进电脑声音
  if (audio || mic) {
    pipeName = `\\\\.\\pipe\\toolbox-rec-${process.pid}-${++pipeSeq}`
    pipeServer = net.createServer((sock) => {
      pipeSock = sock
      sock.on('error', () => {})
    })
    await new Promise((r, j) => { pipeServer.once('error', j); pipeServer.listen(pipeName, r) })
    // 麦克风：单独的 ffmpeg 从 dshow 录，按电脑声音这一路的节拍在 Node 里混（micmix.js 里写了为什么）。
    // Chromium 这边的麦克风先只量音量给控制条；dshow 用不了时才让它混进来。
    const dsList = mic ? dshowAudioDevices() : Promise.resolve([])
    const onChunk = (buf) => {
      // 暂停时照样 mix（麦克风缓冲要跟着电脑声音的节拍消耗，不然继续时积压一大块），只是不写
      const out = micSrc && micSrc.alive ? micSrc.mix(buf) : buf
      if (paused || !pipeSock || pipeSock.destroyed) return
      pipeSock.write(out)
    }
    try {
      lb = await startLoopback(onChunk, {
        mic, micLabel, micMix: false,
        onLevel: (v) => { if (ctlWin && !ctlWin.isDestroyed()) ctlWin.webContents.send('rec-hud-level', v) },
      })
      sound.sys = lb.sys; sound.mic = lb.mic; sound.micName = lb.micName
      if (lb.micNote) { log('麦克风: ' + lb.micNote); sound.micNote = lb.micNote }
      if (lb.sysError) log('系统声音不可用: ' + lb.sysError)
      if (lb.micError) { log('麦克风不可用: ' + lb.micError); sound.micError = lb.micError }
      if (lb.mic) {
        const names = await dsList
        sound.dshow = matchDshow(lb.micName || micLabel, names)
        if (sound.dshow) {
          log(`麦克风走 dshow: ${sound.dshow}`)
          micSrc = startMic({ ffmpeg, device: sound.dshow, log })
          // 打不开 / 中途断开（蓝牙耳机断连）：改回 Chromium 混音，录制不中断
          micSrc.onExit(() => {
            if (micStopping) return
            log('dshow 麦克风退出，改走 Chromium 混音')
            sound.dshow = null
            try { lb && lb.setMicMix(true) } catch {}
          })
        } else { log(`dshow 里没找到「${lb.micName}」（有：${names.join(' / ') || '无'}），麦克风改走 Chromium 混音`); lb.setMicMix(true) }
      }
    } catch (e) {
      log('声音不可用，改为无声录制: ' + e.message)
      if (mic) sound.micError = e.message
      pipeServer.close(); pipeServer = null; pipeName = null
    }
  }

  let dda = null
  try { dda = await ddaOutputFor(display) } catch {}
  fs.mkdirSync(path.dirname(outFile), { recursive: true })

  // 录屏 ffmpeg 只收：0 = 画面，1 = 管道里已经混好的声音（电脑声音 + 麦克风）。
  // 麦克风千万别直接接进来：它一断 ffmpeg 会为了音画同步连画面一起等（见 micmix.js）。
  function buildArgs(out) {
    const args = ['-hide_banner', '-loglevel', 'warning', '-y']
    if (dda) {
      // 偏移相对这块屏左上角（物理像素）
      const ox = Math.max(0, Math.min(ph.x - dda.x, dda.width - W)), oy = Math.max(0, Math.min(ph.y - dda.y, dda.height - H))
      args.push('-thread_queue_size', '1024', '-f', 'lavfi',
        '-i', `ddagrab=output_idx=${dda.idx}:framerate=${fps}:draw_mouse=1:offset_x=${ox}:offset_y=${oy}:video_size=${W}x${H}`)
    } else {
      args.push('-thread_queue_size', '1024', '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1',
        '-offset_x', String(ph.x), '-offset_y', String(ph.y), '-video_size', `${W}x${H}`, '-i', 'desktop')
    }
    if (pipeName) args.push('-thread_queue_size', '1024', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', pipeName)
    if (dda) args.push('-vf', 'hwdownload,format=bgra')
    args.push('-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p')
    if (pipeName) args.push('-c:a', 'aac', '-b:a', '160k')
    args.push('-movflags', '+faststart', out)
    return args
  }
  if (!dda) log('ddagrab 没找到对应输出，退回 gdigrab（选区里有透明窗口时可能会闪）')

  // ---- 屏幕上的边框 + 控制条 ----
  const B = 3
  const db = display.bounds
  const bx = Math.max(db.x, dip.x - B), by = Math.max(db.y, dip.y - B)
  const bb = {
    x: bx, y: by,
    width: Math.min(db.x + db.width, dip.x + dip.width + B) - bx,
    height: Math.min(db.y + db.height, dip.y + dip.height + B) - by,
  }
  const border = hudWindow(bb, 'rec-border.html', { clickThrough: true })

  const CW = (sound.mic ? 260 : 220) + (pausable ? 84 : 0), CH = 52, G = 10
  let cx = Math.min(Math.max(db.x + 8, dip.x + dip.width - CW), db.x + db.width - CW - 8)
  let cy = dip.y + dip.height + G
  if (cy + CH > db.y + db.height - 8) cy = dip.y - G - CH
  if (cy < db.y + 8) { cy = dip.y + dip.height - CH - 16; cx = dip.x + (dip.width - CW) / 2 }
  const cb = { x: Math.round(cx), y: Math.round(cy), width: CW, height: CH }
  const ctl = hudWindow(cb, 'rec-control.html', {
    focusable: false,
    query: { label, max: String(maxSec), mic: sound.mic ? '1' : '0', micName: sound.micName || '', pause: pausable ? '1' : '0' },
  })
  ctlWin = ctl

  // ---- 分段：暂停 = 收尾当前这段，继续 = 另起一段，结束 = 拼起来 ----
  const partName = (n) => pausable ? outFile.replace(/\.mp4$/i, '') + `.part${n}.mp4` : outFile
  const segs = []                    // 已经录好的分段文件
  let proc = null, segNo = 0, stderr = ''
  let segDone = Promise.resolve()    // 当前这段 ffmpeg 退出了就 resolve
  let pausing = false                // 正在为暂停收尾当前这段（这时 ffmpeg 退出不算录制结束）
  let resuming = false, finalizing = false
  let stopping = false, finished = false, resolveDone
  const done = new Promise((r) => { resolveDone = r })
  let recMs = 0, segStart = Date.now()   // 已录的时长（不含暂停）
  const recElapsed = () => recMs + (paused ? 0 : Date.now() - segStart)
  let maxTimer = null
  const armMax = () => {
    clearTimeout(maxTimer)
    if (maxSec > 0) maxTimer = setTimeout(() => stop(), Math.max(0, maxSec * 1000 - recElapsed()))
  }
  armMax()
  const sendState = () => {
    for (const w of [ctl, border]) if (!w.isDestroyed()) w.webContents.send('rec-hud-state', { paused, ms: recElapsed() })
  }

  function spawnSeg() {
    const file = partName(segNo++)
    const args = buildArgs(file)
    log(`ffmpeg ${args.join(' ')}`)
    const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    proc = p
    stderr = ''
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000) })
    let segResolve
    segDone = new Promise((r) => { segResolve = r })
    p.on('error', (e) => { segResolve(); finish({ ok: false, error: e.message }) })
    p.on('exit', (code) => {
      let ok = false
      try { ok = fs.statSync(file).size > 1024 } catch {}
      log(`ffmpeg 退出 code=${code} 累计时长 ${(recElapsed() / 1000).toFixed(1)}s 文件${ok ? '正常' : '无效'}${stderr ? '\n' + stderr.trim() : ''}`)
      if (ok) segs.push(file)
      segResolve()
      if (pausing && !stopping) return   // 暂停收尾，不是结束
      finalize(code)
    })
  }

  // 把分段变成最终文件
  async function finalize(code) {
    if (finalizing || finished) return
    finalizing = true
    const secs = recElapsed() / 1000
    const lastErr = stderr.trim().split('\n').pop() || `ffmpeg 退出码 ${code}`
    if (!pausable) return finish(segs.length ? { ok: true, file: outFile, secs } : { ok: false, error: lastErr })
    if (!segs.length) return finish({ ok: false, error: lastErr })
    if (segs.length === 1) {
      try { fs.renameSync(segs[0], outFile) } catch (e) { return finish({ ok: false, error: e.message }) }
      return finish({ ok: true, file: outFile, secs })
    }
    // 多段：concat 解复用 + -c copy。列表里用相对文件名、cwd 设在同目录，免得中文路径 / 引号转义
    const dir = path.dirname(outFile), list = outFile.replace(/\.mp4$/i, '') + '.parts.txt'
    try {
      fs.writeFileSync(list, segs.map((f) => `file '${path.basename(f)}'`).join('\n') + '\n', 'utf8')
      const cargs = ['-hide_banner', '-loglevel', 'warning', '-y', '-f', 'concat', '-safe', '0', '-i', path.basename(list),
        '-c', 'copy', '-movflags', '+faststart', outFile]
      log(`ffmpeg ${cargs.join(' ')}`)
      const cp = spawn(ffmpeg, cargs, { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      let cerr = ''
      cp.stderr.on('data', (d) => { cerr = (cerr + d).slice(-2000) })
      const code2 = await new Promise((r) => { cp.on('error', () => r(-1)); cp.on('exit', r) })
      let ok = false
      try { ok = fs.statSync(outFile).size > 1024 } catch {}
      try { fs.unlinkSync(list) } catch {}
      if (code2 !== 0 || !ok) {
        log(`拼接分段失败 code=${code2}\n${cerr.trim()}`)
        return finish({ ok: false, error: `分段拼接失败（各段还留在 ${dir}，文件名带 .part）：${cerr.trim().split('\n').pop() || code2}` })
      }
      for (const f of segs) { try { fs.unlinkSync(f) } catch {} }
      finish({ ok: true, file: outFile, secs })
    } catch (e) {
      finish({ ok: false, error: e.message })
    }
  }

  function pause() {
    if (!pausable || paused || stopping || finished || resuming) return
    recMs += Date.now() - segStart
    paused = true; pausing = true
    clearTimeout(maxTimer)
    sendState()
    try { pipeSock && pipeSock.end() } catch {}
    pipeSock = null
    const p = proc
    try { p.stdin.write('q') } catch {}
    setTimeout(() => { if (pausing && p.exitCode === null) try { p.kill() } catch {} }, 5000)
  }
  async function resume() {
    if (!paused || stopping || finished || resuming) return
    resuming = true
    await segDone   // 上一段先收尾完
    resuming = false
    if (stopping || finished) return
    pausing = false; paused = false
    segStart = Date.now()
    armMax()
    sendState()
    spawnSeg()
  }

  function cleanupHud() {
    hudStops.delete(ctl.webContents.id)
    hudPauses.delete(ctl.webContents.id)
    for (const w of [border, ctl]) if (!w.isDestroyed()) w.destroy()
  }
  function finish(res) {
    if (finished) return
    finished = true
    clearTimeout(maxTimer)
    cleanupHud()
    try { lb && lb.stop() } catch {}
    micStopping = true
    try { micSrc && micSrc.stop() } catch {}
    try { pipeSock && pipeSock.destroy() } catch {}
    try { pipeServer && pipeServer.close() } catch {}
    resolveDone(res)
  }
  function stop() {
    if (stopping || finished) return
    stopping = true
    if (!ctl.isDestroyed()) ctl.webContents.send('rec-hud-stopping')
    // 先断音频（EOF），再让 ffmpeg 自己收尾写 moov；5 秒不退就强杀
    try { lb && lb.stop() } catch {}
    micStopping = true
    try { micSrc && micSrc.stop() } catch {}
    try { pipeSock && pipeSock.end() } catch {}
    const p = proc
    if (paused) {
      // 暂停中结束：ffmpeg 早停了（或正在收尾），等它退出后直接拼
      segDone.then(() => finalize(0))
      return
    }
    try { p.stdin.write('q') } catch {}
    setTimeout(() => { if (!finished) try { p.kill() } catch {} }, 5000)
  }
  hudStops.set(ctl.webContents.id, stop)
  hudPauses.set(ctl.webContents.id, () => { if (paused) resume(); else pause() })

  spawnSeg()

  return {
    done, stop, pause, resume, isPaused: () => paused,
    size: { width: W, height: H }, hasAudio: !!pipeName, sound,
  }
}

module.exports = { startRecording }
