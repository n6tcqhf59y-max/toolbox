// 抓鼠标所在那块屏的一帧（物理像素，无损）。
// 截图 / 录屏 / 录动图 / 选字翻译共用。没有 tool.js，加载器不会把这里当工具。
//
// 抓屏顺序：先走 Desktop Duplication（和录屏同一路 ddagrab），能拍到 GDI BitBlt
// 经常拍成黑块的画面——ToDesk / 向日葵等远程桌面、会议软件（腾讯会议、Zoom、Teams）
// 以及其它用 GPU / 覆盖层画出来的窗口。这一路同样会跳过 WDA_EXCLUDEFROMCAPTURE 的窗口
// （译文浮层、字幕条、录制红框）。失败再退回 GDI，再不行才用 Electron desktopCapturer
// （部分环境会把已排除的浮层也拍进去，所以放最后）。
//
// 默认（录屏、选字翻译定住）：先给本进程窗口标 WDA_EXCLUDEFROMCAPTURE，再抓，
//   画面里不含译文浮层 / 字幕条等（和屏幕翻译 OCR 一致）。
// includeOwn: true（截图）：先取消排除，把浮层也拍进图里，再暂时藏起这些窗口，
//   免得它们盖在框选层上叠成两层；调用方结束框选后调 restore() 还原。

const { screen, nativeImage, desktopCapturer, BrowserWindow } = require('electron')
const {
  excludeAllWindows, includeAllWindows, excludeFromCapture, captureScreenRect,
} = require('./win32')

const AFFINITY_SETTLE_MS = 30

function displayUnderCursor() {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function grabViaDxgi(display) {
  const { captureDxgiFrame } = require('./ffmpeg')
  const buf = await captureDxgiFrame(display)
  const image = nativeImage.createFromBuffer(buf)
  if (!image || image.isEmpty()) throw new Error('DXGI 截屏结果为空')
  return image
}

async function grabViaGdi(display) {
  const phys = screen.dipToScreenRect(null, display.bounds)
  const buf = captureScreenRect(phys.x, phys.y, phys.width, phys.height)
  const image = nativeImage.createFromBitmap(buf, { width: phys.width, height: phys.height })
  if (!image || image.isEmpty()) throw new Error('GDI 截屏结果为空')
  return image
}

async function grabViaCapturer(display) {
  const sf = display.scaleFactor
  const size = {
    width: Math.round(display.bounds.width * sf),
    height: Math.round(display.bounds.height * sf),
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })
  let src = sources.find((s) => s.display_id === String(display.id))
  if (!src && sources.length === 1) src = sources[0]
  if (!src) throw new Error(`找不到显示器 ${display.id} 的画面`)
  return src.thumbnail
}

async function captureOnce(display) {
  try { return await grabViaDxgi(display) }
  catch {
    try { return await grabViaGdi(display) }
    catch { return await grabViaCapturer(display) }
  }
}

// 返回 { display, image, restore? }。image 尺寸 = 该屏物理分辨率。
// opts.includeOwn = true → 连本工具的浮层一起拍进 image，并返回 restore() 供框选结束后还原窗口。
async function grabDisplay(display = displayUnderCursor(), opts = {}) {
  if (opts.includeOwn) {
    includeAllWindows()
    await sleep(AFFINITY_SETTLE_MS)
    const image = await captureOnce(display)
    // 已烘进位图的浮层先藏起来，框选层才能直接操作定住画面，不会和真窗口叠两层
    const hidden = []
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (w.isDestroyed() || !w.isVisible()) continue
        w.hide()
        hidden.push(w)
      } catch {}
    }
    return {
      display,
      image,
      restore() {
        for (const w of hidden) {
          try {
            if (w.isDestroyed()) continue
            w.showInactive()
            excludeFromCapture(w)
          } catch {}
        }
      },
    }
  }

  excludeAllWindows()
  await sleep(AFFINITY_SETTLE_MS)
  return { display, image: await captureOnce(display) }
}

module.exports = { displayUnderCursor, grabDisplay }
