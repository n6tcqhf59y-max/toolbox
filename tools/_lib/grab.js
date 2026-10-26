// 抓鼠标所在那块屏的一帧（物理像素，无损）。
// 截图 / 录屏 / 录动图 / 选字翻译共用。没有 tool.js，加载器不会把这里当工具。

const { screen, desktopCapturer } = require('electron')

function displayUnderCursor() {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

// 返回 { display, image }，image 是 nativeImage，尺寸 = 该屏物理分辨率。
// desktopCapturer 的 thumbnailSize 是"装进这个框"，给每块屏各自的物理尺寸，
// 匹配到的那块屏缩放比正好 1:1（别的屏会被缩，但我们不用）。
async function grabDisplay(display = displayUnderCursor()) {
  const sf = display.scaleFactor
  const size = {
    width: Math.round(display.bounds.width * sf),
    height: Math.round(display.bounds.height * sf),
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })
  let src = sources.find((s) => s.display_id === String(display.id))
  if (!src && sources.length === 1) src = sources[0]
  if (!src) throw new Error(`找不到显示器 ${display.id} 的画面`)
  return { display, image: src.thumbnail }
}

module.exports = { displayUnderCursor, grabDisplay }
