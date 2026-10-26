// 把 *.svg 渲染成 PNG + 拼一张对比图：electron render.js
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const dir = process.env.ICON_DIR || __dirname
const out = path.join(dir, 'png')

app.whenReady().then(async () => {
  fs.mkdirSync(out, { recursive: true })
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.svg')).sort()
  const win = new BrowserWindow({ show: false, width: 1400, height: 1000, webPreferences: { offscreen: true } })
  await win.loadURL('data:text/html,<body style="margin:0"></body>')
  const sizes = [512, 64, 32, 16]
  const shots = []
  for (const f of files) {
    const svg = fs.readFileSync(path.join(dir, f), 'utf8')
    const url = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64')
    const res = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image(); img.src = ${JSON.stringify(url)}; await img.decode()
      return ${JSON.stringify(sizes)}.map(s => { const c = document.createElement('canvas'); c.width = c.height = s
        c.getContext('2d').drawImage(img, 0, 0, s, s); return c.toDataURL('image/png') })
    })()`)
    const name = f.replace('.svg', '')
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(res[0].split(',')[1], 'base64'))
    shots.push({ name, urls: res })
  }
  // 对比图：每行 5 个，大图 + 64/32/16 在深浅两种底上
  const cell = s => `<div class="c"><div class="wall"><img src="${s.urls[0]}" width="200"></div><div class="n">${s.name}</div>
    <div class="row dark"><img src="${s.urls[1]}" width="64"><img src="${s.urls[2]}" width="32"><img src="${s.urls[3]}" width="16"></div>
    <div class="row light"><img src="${s.urls[1]}" width="64"><img src="${s.urls[2]}" width="32"><img src="${s.urls[3]}" width="16"></div></div>`
  const html = `<style>body{margin:0;background:#8a93a8;font:600 18px 'Microsoft YaHei UI';display:grid;grid-template-columns:repeat(5,260px);gap:10px;padding:20px;width:1360px;box-sizing:border-box}
    .c{background:#e9ecf3;border-radius:14px;padding:12px;text-align:center}.n{margin:4px 0 8px}
    .row{display:flex;gap:14px;align-items:center;justify-content:center;padding:8px;border-radius:8px;margin-top:6px}
    .wall{background:linear-gradient(135deg,#2b3a67,#6a4c93 50%,#e07a5f);border-radius:10px;padding:10px}.dark{background:#1b1e27}.light{background:#fff}img{image-rendering:auto}</style>${shots.map(cell).join('')}`
  fs.writeFileSync(path.join(dir, 'preview.html'), '<!doctype html><meta charset="utf-8"><title>图标候选</title>' + html)
  await win.loadFile(path.join(dir, 'preview.html'))
  await new Promise(r => setTimeout(r, 800))
  const h = await win.webContents.executeJavaScript('document.body.scrollHeight')
  win.setContentSize(1360, h)
  await new Promise(r => setTimeout(r, 800))
  const img = await win.webContents.capturePage()
  fs.writeFileSync(path.join(dir, 'sheet.png'), img.toPNG())
  app.quit()
})
