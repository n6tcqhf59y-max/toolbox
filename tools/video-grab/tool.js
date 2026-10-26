// 视频获取：点卡片开 / 关「视频下载」窗口（_lib/media/downloader.js）：填视频地址，先直接下（yt-dlp，带浏览器助手给的登录 cookie），
// 下不了自动转网页缓存下载；每条一行进度条。关掉窗口不停下载，后台下完弹提示。
// （跟随网页的小部件 _lib/media/widget.js 现在只给音频获取用）

const { openDownloader } = require('../_lib/media/downloader')

let ctx = null
let dl = null

module.exports = {
  id: 'video-grab',
  name: '视频获取',
  desc: '粘贴视频地址就下载，下不了自动转网页缓存下载，一个个显示进度',
  icon: '🎞️',
  init(c) { ctx = c },
  start() {
    if (dl) { dl.show(); return }
    dl = openDownloader({ ctx, onClosed: () => ctx.notifyState(false) })
  },
  stop() { if (dl) dl.hide() },
  isOn() { return !!dl && dl.visible() },
  dispose() { if (dl) dl.dispose(); dl = null },
}
