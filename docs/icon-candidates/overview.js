// 三轮图标候选的总览大图：electron overview.js → overview.png
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const ROUNDS = [
  ['第一轮 · 圆角底板', 'png'],
  ['第二轮 · 透明卡片（无底板）', 'v2/png'],
  ['第三轮 · 主界面玻璃卡片', 'v3/png'],
]
const IN_USE = 'v2/png/02-右倾紫调.png'

app.whenReady().then(async () => {
  const url = f => 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, f)).toString('base64')
  const sections = ROUNDS.map(([title, dir]) => {
    const files = fs.readdirSync(path.join(__dirname, dir)).filter(f => f.endsWith('.png')).sort()
    return `<h2>${title}</h2><div class="grid">${files.map(f => {
      const rel = dir + '/' + f, [num, ...rest] = f.replace('.png', '').split('-')
      return `<div class="c${rel === IN_USE ? ' use' : ''}"><div class="wall"><img src="${url(rel)}"></div>
        <div class="n"><b>${num}</b>${rest.join('-')}${rel === IN_USE ? '<i>当前在用</i>' : ''}</div></div>`
    }).join('')}</div>`
  }).join('')
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:36px 40px 44px;width:1600px;box-sizing:border-box;background:#14161f;color:#e9ecf3;font:500 20px 'Microsoft YaHei UI'}
    h1{margin:0 0 6px;font-size:34px}p{margin:0 0 10px;color:#9aa3b8}
    h2{margin:34px 0 16px;font-size:24px;color:#c9d1e6;border-left:5px solid #8b5cff;padding-left:12px}
    .grid{display:grid;grid-template-columns:repeat(5,1fr);gap:18px}
    .c{background:#1f2230;border-radius:18px;padding:12px;border:2px solid transparent}.c.use{border-color:#8b5cff}
    .wall{background:linear-gradient(135deg,#2b3a67,#6a4c93 50%,#e07a5f);border-radius:12px;aspect-ratio:1;display:grid;place-items:center}
    .wall img{width:84%}.n{margin-top:10px;text-align:center}.n b{color:#8b9dff;margin-right:8px}
    .n i{font-style:normal;font-size:14px;background:#8b5cff;color:#fff;border-radius:6px;padding:1px 7px;margin-left:8px}
  </style><h1>工具箱 · 图标候选总览</h1><p>底色是模拟桌面壁纸，用来看透明效果</p>${sections}`
  const file = path.join(__dirname, 'overview.html')
  fs.writeFileSync(file, html)
  const win = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { offscreen: true } })
  await win.loadFile(file)
  await new Promise(r => setTimeout(r, 800))
  win.setContentSize(1600, await win.webContents.executeJavaScript('document.body.scrollHeight'))
  await new Promise(r => setTimeout(r, 800))
  fs.writeFileSync(path.join(__dirname, 'overview.png'), (await win.webContents.capturePage()).toPNG())
  app.quit()
})
