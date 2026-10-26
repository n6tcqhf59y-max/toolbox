// 录"电脑正在播放的声音"成 mp3（音频获取直接下载不了时的退路）。
// 声音来源和录屏同一条：Chromium loopback（_lib/loopback.js）→ 48k 双声道 f32 → ffmpeg stdin → libmp3lame。
// 注意 loopback 同一时间只能有一路：录屏 / 录动图正在录时开这个，会把那边的声音抢过来。
//
// startAudioRecording({ outFile, log, onLevel(峰值 0~1) }) → Promise<{ done: Promise<{ ok, file?, error?, secs }>, stop() }>

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { findFfmpeg } = require('../ffmpeg')
const { startLoopback } = require('../loopback')

async function startAudioRecording({ outFile, log = () => {}, onLevel = () => {} }) {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) throw new Error('没找到 ffmpeg。装一个：winget install Gyan.FFmpeg')
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const args = ['-hide_banner', '-loglevel', 'warning', '-y', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
    '-c:a', 'libmp3lame', '-b:a', '192k', outFile]
  log('ffmpeg ' + args.join(' '))
  const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
  let stderr = ''
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-3000) })
  proc.stdin.on('error', () => {})

  let lastLevel = 0
  const onChunk = (buf) => {
    if (proc.exitCode !== null) return
    proc.stdin.write(buf)
    const now = Date.now()
    if (now - lastLevel > 33) {
      lastLevel = now
      let pk = 0
      for (let i = 0; i + 4 <= buf.length; i += 16) { const v = Math.abs(buf.readFloatLE(i)); if (v > pk) pk = v }
      onLevel(Math.min(1, pk))
    }
  }
  let lb
  try { lb = await startLoopback(onChunk, { mic: false }) }
  catch (e) { try { proc.kill() } catch {} throw new Error('拿不到电脑声音：' + e.message) }
  if (!lb.sys) { try { lb.stop(); proc.kill() } catch {} throw new Error('拿不到电脑声音：' + (lb.sysError || '未知原因')) }

  const t0 = Date.now()
  let stopping = false
  const done = new Promise((resolve) => {
    proc.on('exit', (code) => {
      try { lb.stop() } catch {}
      const secs = (Date.now() - t0) / 1000
      let ok = false
      try { ok = fs.statSync(outFile).size > 1024 } catch {}
      log(`录音 ffmpeg 退出 code=${code} 时长 ${secs.toFixed(1)}s${stderr ? '\n' + stderr.trim() : ''}`)
      resolve(ok ? { ok: true, file: outFile, secs } : { ok: false, error: stderr.trim().split('\n').pop() || '没录到声音', secs })
    })
  })
  function stop() {
    if (stopping) return
    stopping = true
    try { lb.stop() } catch {}
    try { proc.stdin.end() } catch {}   // EOF → ffmpeg 自己收尾
    setTimeout(() => { if (proc.exitCode === null) try { proc.kill() } catch {} }, 5000)
  }
  return { done, stop }
}

module.exports = { startAudioRecording }
