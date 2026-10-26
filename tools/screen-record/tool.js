// 录屏：点卡片（或托盘菜单）→ 画面定住框选（回车 = 整块屏）→ 开始录（带电脑声音）
//   框选层顶部「画面比例」条 = 录制画面比例（自由 / 16:9 / 9:16 / 4:3 / 3:4 / 1:1 / 21:9 / 4:5），一进框选就能选，框好后还能拖边角微调，
//   锁了比例就保持比例；记在 screen-record.json 的 ratio。
//   按钮条上「麦克风」开关 = 同时录麦克风（和电脑声音混成一路），▾ 选设备；开没开、选的哪个记在 userData/screen-record.json。
//   → 控制条上「暂停 / 继续」可以反复暂停（暂停期间画面和声音都不录，计时也停），点「结束」（或托盘菜单再点一次）才真正结束
//     → 存 mp4 到桌面（暂停过的分段自动拼成一个文件），右下角提示带「打开文件夹 / 另存为…」。
//   另存为 = 把桌面上那份挪过去，默认目录记住上次选的（screen-record.json 的 saveDir）。

const path = require('path')
const fs = require('fs')
const { app, shell, dialog } = require('electron')
const { grabDisplay } = require('../_lib/grab')
const { openPicker } = require('../_lib/picker')
const { startRecording } = require('../_lib/recorder')
const { showToast } = require('../_lib/toast')
const { stamp, sleep } = require('../_lib/util')

const RATIOS = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9', '4:5']
let ctx = null
let picking = false
let rec = null

// 记住上次「麦克风」开没开、选的哪个设备（设备名，'' = 系统默认）
const prefsFile = () => path.join(ctx.userData, 'screen-record.json')
function loadPrefs() { try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) } catch { return {} } }
function savePrefs(p) { try { fs.writeFileSync(prefsFile(), JSON.stringify(p)) } catch (e) { ctx.log('screen-record 存设置失败: ' + e.message) } }

async function run() {
  if (rec) { rec.stop(); return }   // 录制中再按 = 停止
  if (picking) return
  picking = true
  const prefs = loadPrefs()
  let display, res
  try {
    const g = await grabDisplay()
    display = g.display
    res = await openPicker({
      display, image: g.image, enterAll: true,
      hint: '先选上面的画面比例，再拖动框选 · 框好后拖边角微调 · 回车录整块屏 · Esc 取消',
      resize: true,
      buttons: [
        { id: 'ratio', label: '比例', icon: 'ratio', ratios: RATIOS, ratio: prefs.ratio || '' },
        { id: 'mic', label: '麦克风', icon: 'mic', toggle: true, on: !!prefs.mic, devices: 'audioinput', device: prefs.micLabel || '' },
        { id: 'rec', label: '开始录制', icon: 'rec', primary: true },
      ],
    })
  } finally { picking = false }
  if (!res) return
  res.close()
  const mic = !!res.toggles.mic, micLabel = res.devices.mic || ''
  const ratio = res.ratios.ratio || ''
  if (mic !== !!prefs.mic || micLabel !== (prefs.micLabel || '') || ratio !== (prefs.ratio || '')) savePrefs({ ...prefs, mic, micLabel, ratio })
  await sleep(150) // 等框选层真的从屏幕上撤掉，别录进第一帧

  const out = path.join(app.getPath('desktop'), `录屏_${stamp()}.mp4`)
  const big = res.phys.width * res.phys.height > 1920 * 1080
  try {
    rec = await startRecording({
      display, rect: res.rect, fps: 30, audio: true, mic, micLabel, outFile: out,
      preset: big ? 'superfast' : 'veryfast', crf: 23, label: '录屏', pausable: true, log: ctx.log,
    })
  } catch (e) {
    showToast({ display, title: '录屏没能开始', body: e.message, ms: 8000 })
    return
  }
  const snd = rec.sound || {}
  const what = [snd.sys && '电脑声音', snd.mic && '麦克风'].filter(Boolean).join(' + ')
  ctx.setStatus(what ? `录制中（${what}）…` : '录制中（无声）…')
  const micFail = mic && !snd.mic ? `麦克风没录上：${snd.micError || '未知原因'}` : ''
  const r = await rec.done
  rec = null
  ctx.setStatus('')
  if (r.ok) {
    showToast({
      display, title: micFail ? '录屏已保存到桌面（没有麦克风声音）' : '录屏已保存到桌面',
      body: micFail || path.basename(out),
      onClick: () => shell.showItemInFolder(out), ms: 15000,
      actions: [
        { id: 'open', label: '打开文件夹', onClick: () => shell.showItemInFolder(out) },
        { id: 'save-as', label: '另存为…', onClick: () => saveAs(out, display) },
      ],
    })
  } else {
    showToast({ display, title: '录屏失败', body: r.error, ms: 8000 })
  }
}

// 另存为：把桌面上录好的文件挪到用户选的位置
async function saveAs(file, display) {
  const prefs = loadPrefs()
  const dir = prefs.saveDir && fs.existsSync(prefs.saveDir) ? prefs.saveDir : path.join(app.getPath('videos'), '工具箱')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const r = await dialog.showSaveDialog({
    title: '录屏另存为',
    defaultPath: path.join(dir, path.basename(file)),
    filters: [{ name: 'MP4 视频', extensions: ['mp4'] }],
  })
  if (r.canceled || !r.filePath || path.resolve(r.filePath) === path.resolve(file)) return
  const dst = /\.mp4$/i.test(r.filePath) ? r.filePath : r.filePath + '.mp4'
  try {
    try { fs.renameSync(file, dst) } catch (e) {
      if (e.code !== 'EXDEV' && e.code !== 'EEXIST' && e.code !== 'EPERM') throw e
      fs.copyFileSync(file, dst); fs.unlinkSync(file)   // 跨盘 / 目标已存在（对话框里已确认覆盖）
    }
    savePrefs({ ...loadPrefs(), saveDir: path.dirname(dst) })
    showToast({ display, title: '已另存', body: dst, onClick: () => shell.showItemInFolder(dst), ms: 7000 })
  } catch (e) {
    ctx.log('录屏另存为失败: ' + e.message)
    showToast({ display, title: '另存为失败', body: e.message, ms: 8000 })
  }
}

module.exports = {
  id: 'screen-record',
  name: '屏幕录制',
  desc: '框选区域或整块屏录成 mp4，可选 16:9 / 9:16 等画面比例，带电脑声音，可选录麦克风',
  icon: '🎬',
  kind: 'action',
  init(c) { ctx = c },
  run,
  dispose() { if (rec) rec.stop() },
}
