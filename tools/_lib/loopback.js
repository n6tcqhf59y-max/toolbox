// 录"电脑里正在播放的声音"。本机 ffmpeg 没有 WASAPI 输入、dshow 里也没有立体声混音，
// 所以借 Chromium：getDisplayMedia + audio:'loopback'，在一个隐藏窗口里用 AudioWorklet
// 拿到 48kHz 双声道 float32 交错 PCM，逐块回调给调用方（录屏把它写进 ffmpeg 的命名管道）。
//
// 可选 mic：再录麦克风（micLabel = 设备名，'' = 系统默认），和系统声音混成一路（两路任一成功即可）。
// onLevel({ pk 峰值 0~1, bands 16 段频谱 0~1 }) 约 30 次/秒，只量麦克风那一路，给控制条画声波。
//
// micMix: false = 麦克风只量音量、不混进 onChunk 的输出；setMicMix(true) 可以再接进来。
//
// startLoopback(onChunk, { mic, micLabel, micMix, onLevel }) → Promise<{ stop(), setMicMix(on), sys, mic, micName?, micNote?, sysError?, micError? }>；两路都失败 reject（调用方退回无声录制）。

const path = require('path')
const { BrowserWindow, ipcMain, session, desktopCapturer } = require('electron')

const PARTITION = 'toolbox-loopback'
let handlerSet = false
let active = null // { win, onChunk, resolve, reject }

function setup() {
  if (handlerSet) return
  handlerSet = true
  session.fromPartition(PARTITION).setDisplayMediaRequestHandler((_req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((s) => {
      cb({ video: s[0], audio: 'loopback' })
    }).catch(() => cb({}))
  })
  // 麦克风：这个隐藏窗口只放本地页面，媒体权限直接给
  const ses = session.fromPartition(PARTITION)
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'))
  ses.setPermissionCheckHandler((_wc, perm) => perm === 'media')
  ipcMain.on('lb-chunk', (e, buf) => {
    if (active && e.sender === active.win.webContents) active.onChunk(Buffer.from(buf))
  })
  ipcMain.on('lb-level', (e, v) => {
    if (active && e.sender === active.win.webContents && active.onLevel) active.onLevel(v)
  })
  ipcMain.on('lb-state', (e, st) => {
    if (!active || e.sender !== active.win.webContents) return
    if (st.ok) active.resolve(st)
    else active.reject(new Error(st.error || 'loopback 失败'))
  })
}

function startLoopback(onChunk, { mic = false, micLabel = '', micMix = true, onLevel = null } = {}) {
  setup()
  if (active) stopActive()
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      show: false, width: 200, height: 100, skipTaskbar: true,
      webPreferences: {
        partition: PARTITION,
        preload: path.join(__dirname, 'loopback-preload.js'),
        contextIsolation: true, backgroundThrottling: false,
      },
    })
    const me = { win, onChunk, onLevel, resolve: null, reject: null }
    const timer = setTimeout(() => me.reject(new Error('loopback 启动超时')), 5000)
    me.resolve = (st = {}) => {
      clearTimeout(timer)
      resolve({
        stop: () => { if (active === me) stopActive() },
        setMicMix: (on) => { if (!win.isDestroyed()) win.webContents.send('lb-mic-mix', !!on) }, sys: !!st.sys, mic: !!st.mic, micName: st.micName, micNote: st.micNote, sysError: st.sysError, micError: st.micError })
    }
    me.reject = (err) => { clearTimeout(timer); if (active === me) stopActive(); reject(err) }
    active = me
    win.loadFile(path.join(__dirname, 'loopback.html'), { query: { mic: mic ? '1' : '0', micLabel: micLabel || '', micMix: micMix ? '1' : '0' } })
  })
}

function stopActive() {
  const a = active
  active = null
  if (a && !a.win.isDestroyed()) a.win.destroy()
}

module.exports = { startLoopback }
