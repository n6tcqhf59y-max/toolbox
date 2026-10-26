// 录动图：框选 → 录（15 帧/秒，最长 60 秒，无声）→ 停止后两遍调色板转成 gif
//   → 存到 图片\工具箱，并把文件放进剪贴板（聊天软件里直接粘贴）。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { app, shell } = require('electron')
const { grabDisplay } = require('../_lib/grab')
const { openPicker } = require('../_lib/picker')
const { startRecording } = require('../_lib/recorder')
const { findFfmpeg } = require('../_lib/ffmpeg')
const { showToast } = require('../_lib/toast')
const { stamp, sleep, copyFileToClipboard } = require('../_lib/util')
const { showNotice } = require('../_lib/notice')

const FPS = 15
const MAX_SEC = 60

let ctx = null
let picking = false
let rec = null

function toGif(src, out) {
  return new Promise((resolve) => {
    // palettegen 按整段统计颜色，paletteuse 只重画变化的矩形（diff_mode），体积小、不花屏
    const vf = `fps=${FPS},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`
    const p = spawn(findFfmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vf', vf, '-loop', '0', out],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('exit', (code) => resolve(code === 0 ? null : (err.trim() || `ffmpeg 退出码 ${code}`)))
    p.on('error', (e) => resolve(e.message))
  })
}

async function run() {
  if (rec) { rec.stop(); return }
  if (picking) return
  picking = true
  let display, res
  try {
    const g = await grabDisplay()
    display = g.display
    res = await openPicker({
      display, image: g.image, enterAll: true,
      hint: `拖动框选动图区域 · 最长 ${MAX_SEC} 秒 · Esc 取消`,
      buttons: [{ id: 'rec', label: '开始录制', icon: 'rec', primary: true }],
    })
  } finally { picking = false }
  if (!res) return
  res.close()
  await sleep(150)

  const tmp = path.join(os.tmpdir(), `toolbox-gif-${process.pid}-${Date.now()}.mp4`)
  const out = path.join(app.getPath('pictures'), '工具箱', `动图_${stamp()}.gif`)
  try {
    rec = await startRecording({
      display, rect: res.rect, fps: FPS, audio: false, outFile: tmp,
      preset: 'ultrafast', crf: 12, maxSec: MAX_SEC, label: '动图', log: ctx.log,
    })
  } catch (e) {
    showToast({ display, title: '动图没能开始', body: e.message, ms: 8000 })
    return
  }
  ctx.setStatus('录制中…')
  const r = await rec.done
  rec = null
  if (!r.ok) {
    ctx.setStatus('')
    showToast({ display, title: '动图录制失败', body: r.error, ms: 8000 })
    return
  }

  ctx.setStatus('正在生成 GIF…')
  const t = showToast({ display, title: '正在生成 GIF…', body: `${r.secs.toFixed(1)} 秒`, ms: 0 })
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const err = await toGif(tmp, out)
  try { fs.unlinkSync(tmp) } catch {}
  ctx.setStatus('')
  if (err) {
    ctx.log('gif 转换失败: ' + err)
    t.update({ title: '生成 GIF 失败', body: err.split('\n').pop(), ms: 8000 })
    return
  }
  const copied = await copyFileToClipboard(out)
  if (copied) showNotice({ text: 'GIF 已复制到剪贴板', display })
  const mb = (fs.statSync(out).size / 1048576).toFixed(1)
  t.update({
    title: copied ? 'GIF 已保存并复制' : 'GIF 已保存',
    body: `${path.basename(out)} · ${mb} MB · 点击打开所在文件夹`,
    onClick: () => shell.showItemInFolder(out), ms: 7000,
  })
}

module.exports = {
  id: 'gif-record',
  name: '动图录制',
  desc: `框选区域录成 GIF（最长 ${MAX_SEC} 秒），自动复制`,
  icon: '🎞️',
  kind: 'action',
  init(c) { ctx = c },
  run,
  dispose() { if (rec) rec.stop() },
}
