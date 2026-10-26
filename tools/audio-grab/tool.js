// 音频获取：点卡片在屏幕上开 / 关一个小部件（_lib/media/widget.js，和视频获取共用），
// 它跟着用户正在看的浏览器页面，用 yt-dlp 解析并下载；下载不了时读页面缓存（浏览器助手扩展），再不行才录制。小部件上点 ✕ 也算关掉。

const { openWidget } = require('../_lib/media/widget')

let ctx = null
let widget = null

module.exports = {
  id: 'audio-grab',
  name: '音频获取',
  desc: '把浏览器当前网页里的音频下成 mp3 / m4a，下不了就存网页的缓存',
  icon: '🎧',
  init(c) { ctx = c },
  start() {
    if (widget) return
    widget = openWidget({
      mode: 'audio', ctx,
      onClosed: () => { widget = null; ctx.notifyState(false) },
    })
  },
  stop() { if (widget) widget.close() },
  isOn() { return !!widget },
  dispose() { if (widget) widget.close() },
}
