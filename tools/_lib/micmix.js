// 麦克风：单独一个 ffmpeg 从 dshow 录（48k 单声道 f32 → stdout），在 Node 里按"电脑声音"那一路的节拍混进去。
//
// 为什么不把 dshow 直接接进录屏的 ffmpeg：AirPods 这类蓝牙麦克风在这台机器上数据断断续续（实测 6 秒声音要 11 秒才凑齐，
// 中途一停就是一两秒）。它在录屏 ffmpeg 里时，ffmpeg 为了音画同步会连画面一起等 —— 9 秒视频只剩 16 帧。
// 现在录屏 ffmpeg 只收一路永远不断的声音（Chromium loopback 的节拍，没声音也是一串 0），麦克风断了只是那一段没人声。
//
// startMic({ ffmpeg, device, log }) → { mix(stereoF32Buffer) → Buffer, stop(), onExit(cb), alive }
//   mix：拿一块交错双声道 f32（电脑声音），从麦克风缓冲里取等长一段叠上去，再过一个简单限幅，返回新 Buffer。
//   抖动缓冲：先攒够 PRIME 才开始放；放空了补 0 并重新攒；积压超过 MAX 丢掉最旧的（蓝牙一下子吐出一大坨时延迟不会越积越大）。

// 蓝牙耳机保活（bt-keepalive.ps1）：录麦克风期间往同一副耳机的输出端点一直送静音。AirPods 只有上行没有下行时
// 开麦 2.5 秒后就断流（每 7 秒只送 2 秒），这才是前几轮"中间几秒没声音"的根因；送着静音就一直连续。
// 不是蓝牙的麦克风找不到同名输出端点就什么也不做；找到了（USB 耳机等）送静音也无害。

const path = require('path')
const { spawn } = require('child_process')

const SR = 48000
const PRIME = Math.round(SR * 0.08)   // 80ms
const MAX = Math.round(SR * 0.35)     // 350ms
const LIMIT = 0.89                    // 约 -1dB

// "耳机 (AirPods - Find My)" → "AirPods - Find My"：输入、输出端点括号里是同一个设备名。dshow 名截在 31 字时可能没有右括号
function deviceKey(name) {
  const m = /\(([^)]+)\)?\s*$/.exec(name || '')
  return (m ? m[1] : name || '').trim()
}

function startKeepalive(device, log) {
  const key = deviceKey(device)
  if (!key) return null
  let kp
  try {
    kp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'bt-keepalive.ps1'), '-Match', key],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) { log(`耳机保活起不来: ${e.message}`); return null }
  const t0 = Date.now()
  let out = '', said = false, err = ''
  kp.stdout.on('data', (d) => {
    out += d
    if (!said && out.includes('\n')) { said = true; log(`耳机保活 ${out.trim()}（${Date.now() - t0}ms）`) }
  })
  kp.stderr.on('data', (d) => { err = (err + d).slice(-1000) })
  kp.on('exit', (code) => { if (!said || code) log(`耳机保活退出 code=${code}${err ? ' ' + err.trim() : ''}`) })
  kp.on('error', () => {})
  return {
    stop() {
      try { kp.stdin.end() } catch {}
      setTimeout(() => { if (kp.exitCode === null) try { kp.kill() } catch {} }, 1500)
    },
  }
}

function startMic({ ffmpeg, device, log = () => {} }) {
  const keep = startKeepalive(device, log)
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'dshow', '-audio_buffer_size', '50', '-i', `audio=${device}`,
    // 80Hz 高通：去直流和超低频（ToDesk 虚拟麦克风就在 15Hz 以下近满格地摆）
    '-af', 'highpass=f=80', '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-']
  const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let err = ''
  proc.stderr.on('data', (d) => { err = (err + d).slice(-2000) })

  // 缓冲：一串 Float32Array，head 指第一块里已经读到哪
  const q = []
  let head = 0, avail = 0, primed = false, rest = null
  let underruns = 0, dropped = 0
  proc.stdout.on('data', (b) => {
    if (rest) { b = Buffer.concat([rest, b]); rest = null }
    const n = Math.floor(b.length / 4)
    if (b.length % 4) rest = b.subarray(n * 4)
    if (!n) return
    const f = new Float32Array(n)
    for (let i = 0; i < n; i++) f[i] = b.readFloatLE(i * 4)
    q.push(f); avail += n
    while (avail > MAX && q.length) {   // 积压太多：丢最旧的
      const drop = Math.min(q[0].length - head, avail - PRIME)
      head += drop; avail -= drop; dropped += drop
      if (head >= q[0].length) { q.shift(); head = 0 }
    }
  })

  function take(n) {
    const out = new Float32Array(n)
    if (!primed) { if (avail >= PRIME) primed = true; else return out }
    let o = 0
    while (o < n && q.length) {
      const c = q[0], k = Math.min(n - o, c.length - head)
      out.set(c.subarray(head, head + k), o)
      o += k; head += k; avail -= k
      if (head >= c.length) { q.shift(); head = 0 }
    }
    if (o < n) { primed = false; underruns++ }   // 放空了：剩下补 0，重新攒
    return out
  }

  let gain = 1
  function mix(buf) {
    const frames = Math.floor(buf.length / 8)
    const m = take(frames)
    const out = Buffer.allocUnsafe(frames * 8)
    let peak = 0
    const tmp = new Float32Array(frames * 2)
    for (let i = 0; i < frames; i++) {
      const l = buf.readFloatLE(i * 8) + m[i], r = buf.readFloatLE(i * 8 + 4) + m[i]
      tmp[i * 2] = l; tmp[i * 2 + 1] = r
      const a = Math.max(Math.abs(l), Math.abs(r)); if (a > peak) peak = a
    }
    // 限幅：这块峰值超了就立刻压到 LIMIT，之后慢慢放回 1（约 0.3 秒）
    const want = peak > LIMIT ? LIMIT / peak : 1
    const g0 = gain
    gain = want < gain ? want : Math.min(want, gain + (1 - gain) * 0.12)
    for (let i = 0; i < frames * 2; i++) {
      const g = g0 + (gain - g0) * (i / (frames * 2))
      out.writeFloatLE(Math.max(-1, Math.min(1, tmp[i] * Math.min(g, want))), i * 4)
    }
    return out
  }

  let exitCb = null, exited = false
  proc.on('exit', (code) => {
    exited = true
    if (keep) keep.stop()
    log(`麦克风 ffmpeg 退出 code=${code} 放空 ${underruns} 次 丢弃 ${(dropped / SR).toFixed(2)}s${err ? '\n' + err.trim() : ''}`)
    if (exitCb) exitCb(code)
  })
  proc.on('error', (e) => { err += e.message })

  return {
    mix,
    get alive() { return !exited },
    onExit(cb) { exitCb = cb },
    stop() { if (keep) keep.stop(); if (!exited) { try { proc.stdin.write('q') } catch {} setTimeout(() => { if (!exited) try { proc.kill() } catch {} }, 1500) } },
  }
}

module.exports = { startMic }
