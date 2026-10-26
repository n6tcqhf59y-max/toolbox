// 找 ffmpeg.exe：工具箱自带 → PATH → winget 装的 Gyan.FFmpeg。找不到返回 null。

const fs = require('fs')
const path = require('path')
const { execFileSync, execFile } = require('child_process')

let cached
function findFfmpeg() {
  if (cached !== undefined) return cached
  const cands = [path.join(__dirname, 'ffmpeg.exe')]
  try {
    const out = execFileSync('where.exe', ['ffmpeg'], { encoding: 'utf8', windowsHide: true })
    cands.push(...out.split(/\r?\n/).filter(Boolean))
  } catch {}
  const wg = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages')
  try {
    for (const d of fs.readdirSync(wg)) {
      if (!/^Gyan\.FFmpeg/i.test(d)) continue
      for (const sub of fs.readdirSync(path.join(wg, d))) {
        cands.push(path.join(wg, d, sub, 'bin', 'ffmpeg.exe'))
      }
    }
  } catch {}
  cached = cands.find((p) => { try { return fs.statSync(p).isFile() } catch { return false } }) || null
  return cached
}

// ddagrab（Desktop Duplication）的输出编号 → 物理尺寸。ddagrab 只认 output_idx、日志里只有尺寸没有位置，
// 所以挨个试 0,1,2… 读 "Opened dxgi output N with dimensions WxH"，第一个打不开的就停。
// 结果缓存；显示器变了调 resetDdaOutputs()。
let ddaCache = null
function probeOne(ff, i) {
  return new Promise((resolve) => {
    execFile(ff, ['-hide_banner', '-loglevel', 'verbose', '-f', 'lavfi', '-i', `ddagrab=output_idx=${i}:framerate=5`, '-frames:v', '1', '-f', 'null', '-'],
      { windowsHide: true, timeout: 8000 }, (_err, _out, err) => {
        const m = /Opened dxgi output (\d+) with dimensions (\d+)x(\d+)/.exec(err || '')
        resolve(m ? { idx: i, width: +m[2], height: +m[3] } : null)
      })
  })
}
function ddaOutputs() {
  if (ddaCache) return ddaCache
  const ff = findFfmpeg()
  ddaCache = (async () => {
    const out = []
    if (!ff) return out
    for (let i = 0; i < 8; i++) {
      const o = await probeOne(ff, i)
      if (!o) break
      out.push(o)
    }
    return out
  })()
  return ddaCache
}
function resetDdaOutputs() { ddaCache = null }

// dshow 里的音频采集设备名（麦克风）。每次现查（蓝牙耳机连上/断开会变），约 0.2 秒。
function dshowAudioDevices() {
  const ff = findFfmpeg()
  if (!ff) return Promise.resolve([])
  return new Promise((resolve) => {
    execFile(ff, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' }, (_err, _out, err) => {
        const names = []
        for (const m of String(err || '').matchAll(/"([^"]+)" \(audio\)/g)) names.push(m[1])
        resolve(names)
      })
  })
}

// Chromium 给的麦克风名 → dshow 设备名。dshow 名字是同一个端点名，但最长 31 个字符会被截断。
function matchDshow(label, names) {
  if (!label) return null
  const norm = (x) => x.replace(/^(Default|默认|Communications|通讯)\s*-\s*/i, '').trim().toLowerCase()
  const l = norm(label)
  return names.find((n) => norm(n) === l)
    || names.find((n) => n.length >= 28 && l.startsWith(norm(n)))
    || names.find((n) => norm(n).includes(l) || l.includes(norm(n)))
    || null
}

module.exports = { findFfmpeg, ddaOutputs, resetDdaOutputs, dshowAudioDevices, matchDshow }
