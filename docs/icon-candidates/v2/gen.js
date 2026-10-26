// 第二轮：只要「叠层玻璃卡」的卡片本身，无底板。node gen.js
const fs = require('fs')
const path = require('path')

const FONT = `font-family="Microsoft YaHei UI, Microsoft YaHei, Segoe UI, sans-serif" font-weight="700"`
const COMMON = `
<filter id="frost" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="24"/></filter>
<filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="22"/></filter>
<filter id="glyph" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#0a0f30" flood-opacity=".35"/></filter>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset=".5" stop-color="#fff" stop-opacity=".3"/><stop offset="1" stop-color="#fff" stop-opacity=".7"/></linearGradient>
<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".45"/><stop offset=".45" stop-color="#fff" stop-opacity=".1"/><stop offset="1" stop-color="#fff" stop-opacity=".03"/></linearGradient>`

const text = (x, y, size, s, fill = '#fff', extra = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" ${FONT} fill="${fill}" text-anchor="middle" dominant-baseline="central" ${extra}>${s}</text>`
function corners(x1, y1, x2, y2, len, w, color = '#fff') {
  const p = `M${x1} ${y1 + len}V${y1}H${x1 + len}M${x2 - len} ${y1}H${x2}V${y1 + len}M${x2} ${y2 - len}V${y2}H${x2 - len}M${x1 + len} ${y2}H${x1}V${y2 - len}`
  return `<path d="${p}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`
}
const recDot = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r * 1.45}" fill="none" stroke="#fff" stroke-width="${r * 0.22}"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="#ff4d5e"/>`
const rrect = (x1, y1, x2, y2, r) => `<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="${r}"/>`

// 2D 仿射矩阵求逆（a b c d e f）
function invMatrix([a, b, c, d, e, f]) {
  const k = a * d - b * c
  return `matrix(${d / k} ${-b / k} ${-c / k} ${a / k} ${(c * f - d * e) / k} ${(b * e - a * f) / k})`
}

// cards 从后往前：{ shape, t, inv, fill:[c1,c2,a1,a2], content }
// 每张卡透过自己看到的是它之前所有卡（L 层嵌套），形成真实的叠层透明
// outline：卡片外再压一圈深色细边，白底上也看得清；rim：白色描边粗细（小尺寸版要加粗）
// pad：画布边长 / 卡片包围盒边长；shadow：是否画整体投影（小尺寸不画，省出边距）
function make(name, cards, { outline = false, rim = 6, dir = __dirname, pad = 1.12, shadow = true } = {}) {
  let defs = '', acc = '', shadowMask = ''
  cards.forEach((c, i) => {
    const [c1, c2, a1 = .85, a2 = .85] = c.fill
    defs += `<linearGradient id="f${i}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}" stop-opacity="${a1}"/><stop offset="1" stop-color="${c2}" stop-opacity="${a2}"/></linearGradient>
<clipPath id="c${i}">${c.shape}</clipPath>`
    shadowMask += `<g transform="${c.t || ''}" fill="#000">${c.shape}</g>`
    const behind = i ? `<g filter="url(#frost)"><use href="#L${i - 1}" transform="${c.inv || ''}"/></g>` : ''
    const card = `<g transform="${c.t || ''}">
<g clip-path="url(#c${i})">${behind}<g fill="url(#f${i})">${c.shape}</g><g fill="url(#sheen)">${c.shape}</g></g>
${outline ? `<g fill="none" stroke="#1b2350" stroke-opacity=".3" stroke-width="${rim + 8}">${c.shape}</g>` : ""}
<g fill="none" stroke="url(#rim)" stroke-width="${rim}">${c.shape}</g>
<g filter="url(#glyph)">${c.content || ''}</g></g>`
    acc = `<g id="L${i}">${acc}${card}</g>`
  })
  // 整体投影只画在卡片轮廓外面，免得透过半透明卡片看到自己的影子
  const shadowShapes = shadowMask.replace(/fill="#000"/g, 'fill="#0a0f30"')
  // 按所有卡片四角的包围盒取正方形 viewBox，让卡片撑满画布（留 6% 给投影）
  const pts = cards.flatMap(c => {
    const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(k => +c.shape.match(new RegExp(' ' + k + '="([-\\d.]+)'))[1])
    const [a, b, cc, d, e, f] = c.m || [1, 0, 0, 1, 0, 0]
    // 沿圆角矩形轮廓取点（直接用四个直角会把旋转后的包围盒算大）
    const r = +(c.shape.match(/ rx="([d.]+)/) || [0, 0])[1]
    const outline = [[x + r, y + r, 180], [x + w - r, y + r, 270], [x + w - r, y + h - r, 0], [x + r, y + h - r, 90]]
      .flatMap(([ox, oy, a0]) => [...Array(10)].map((_, k) => { const t = (a0 + k * 10) * Math.PI / 180; return [ox + r * Math.cos(t), oy + r * Math.sin(t)] }))
    return outline.map(([px, py]) => [a * px + cc * py + e, b * px + d * py + f])
  })
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
  const S = Math.max(x1 - x0, y1 - y0) * pad, vb = [(x0 + x1 - S) / 2, (y0 + y1 - S) / 2 + S * .015, S, S].map(Math.round).join(' ')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="1024" height="1024">
<defs>${COMMON}${defs}
<mask id="outside" maskUnits="userSpaceOnUse" x="-500" y="-500" width="2024" height="2024"><rect x="-500" y="-500" width="2024" height="2024" fill="#fff"/>${shadowMask}</mask>
</defs>
${shadow ? `<g mask="url(#outside)"><g filter="url(#shadow)" opacity=".35" transform="translate(0 20)">${shadowShapes}</g></g>` : ""}
<g id="art">${acc}</g>
</svg>`
  fs.writeFileSync(path.join(dir, name + '.svg'), svg)
}

const R = (a, cx = 512, cy = 1000) => {
  const k = a * Math.PI / 180, c = Math.cos(k), s = Math.sin(k)
  return { t: `rotate(${a} ${cx} ${cy})`, inv: `rotate(${-a} ${cx} ${cy})`, m: [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy] }
}
const CARD = rrect(292, 232, 732, 792, 72)
const FROST = ['#ffffff', '#e8eeff', .38, .2]

// 01 经典三卡：粉/青/毛玻璃
make('01-经典三卡', [
  { shape: CARD, ...R(-22), fill: ['#ff7eb6', '#ff9f6b'], content: recDot(385, 330, 40) },
  { shape: CARD, ...R(-8), fill: ['#4ff0ff', '#5b7cff'], content: corners(345, 290, 470, 415, 44, 22) },
  { shape: CARD, ...R(8), fill: FROST, content: text(512, 450, 200, '文') + text(512, 640, 150, 'A', '#fff', 'opacity=".92"') },
])

// 02 右倾三卡：紫调，前卡「译」
make('02-右倾紫调', [
  { shape: CARD, ...R(16), fill: ['#8b5cff', '#4f7cff'], content: recDot(640, 330, 40) },
  { shape: CARD, ...R(8), fill: ['#ff5fa2', '#b45cff'], content: corners(555, 290, 680, 415, 44, 22) },
  { shape: CARD, ...R(-8), fill: FROST, content: text(512, 520, 260, '译') },
])

// 03 双卡：一张彩色一张玻璃
make('03-双卡', [
  { shape: CARD, ...R(-14), fill: ['#4f7cff', '#a14bff'], content: recDot(390, 330, 40) },
  { shape: CARD, ...R(7), fill: FROST, content: text(512, 450, 200, '文') + text(512, 640, 150, 'A', '#fff', 'opacity=".92"') },
])

// 04 四卡扇：录屏 / GIF / 截图 / 翻译 各一张
make('04-四卡扇', [
  { shape: CARD, ...R(-30, 512, 1060), fill: ['#ff7eb6', '#ff5f6d'], content: recDot(385, 330, 38) },
  { shape: CARD, ...R(-15, 512, 1060), fill: ['#ffc861', '#ff9f43'], content: text(400, 330, 80, 'GIF') },
  { shape: CARD, ...R(0, 512, 1060), fill: ['#4ff0ff', '#4f7cff'], content: corners(350, 280, 470, 400, 42, 22) },
  { shape: CARD, ...R(15, 512, 1060), fill: FROST, content: text(512, 450, 200, '文') + text(512, 640, 150, 'A', '#fff', 'opacity=".92"') },
])

// 05 平移错位：不旋转，斜向叠三层
make('05-错位叠层', [
  { shape: rrect(190, 150, 610, 650, 70), fill: ['#b45cff', '#7b5cff'], content: recDot(280, 240, 36) },
  { shape: rrect(302, 262, 722, 762, 70), fill: ['#4ff0ff', '#4f7cff'], content: corners(345, 305, 450, 410, 38, 20) },
  { shape: rrect(414, 374, 834, 874, 70), fill: FROST, content: text(624, 580, 180, '文') + text(624, 750, 130, 'A', '#fff', 'opacity=".92"') },
])

// 06 等距层叠：像图层面板的三片玻璃
{
  const sq = rrect(0, 0, 420, 420, 70)
  const layer = y => { const m = [0.866, 0.5, -0.866, 0.5, 512, y]; return { t: `matrix(${m.join(' ')})`, inv: invMatrix(m), m } }
  make('06-等距层叠', [
    { shape: sq, ...layer(390), fill: ['#ff7eb6', '#ff9f6b'] },
    { shape: sq, ...layer(270), fill: ['#4ff0ff', '#5b7cff'] },
    { shape: sq, ...layer(150), fill: FROST, content: corners(90, 90, 330, 330, 80, 30) },
  ])
}

// 07 方卡扇：正方卡，前卡是取景框里一个「文」
{
  const SQ = rrect(272, 272, 752, 752, 96)
  make('07-方卡扇', [
    { shape: SQ, ...R(-20), fill: ['#34d399', '#10b7c8'], content: recDot(370, 370, 40) },
    { shape: SQ, ...R(-6), fill: ['#4f9dff', '#5b5cff'] },
    { shape: SQ, ...R(9), fill: FROST, content: corners(340, 340, 684, 684, 90, 30) + text(512, 518, 200, '文') },
  ])
}

// 08 交叉双卡：X 形
make('08-交叉双卡', [
  { shape: CARD, ...R(-16, 512, 512), fill: ['#ff5fa2', '#8b5cff'], content: recDot(385, 310, 40) },
  { shape: CARD, ...R(16, 512, 512), fill: FROST, content: text(512, 450, 200, '文') + text(512, 640, 150, 'A', '#fff', 'opacity=".92"') },
])

// 09 深色调：深蓝/墨绿卡，浅色任务栏上更显眼
make('09-深色调', [
  { shape: CARD, ...R(-22), fill: ['#1e3a8a', '#0ea5e9', .9, .9], content: recDot(385, 330, 40) },
  { shape: CARD, ...R(-8), fill: ['#0f766e', '#14b8a6', .9, .9], content: corners(345, 290, 470, 415, 44, 22) },
  { shape: CARD, ...R(8), fill: ['#c7d7ff', '#8fb0ff', .45, .25], content: text(512, 450, 200, '文') + text(512, 640, 150, 'A', '#fff', 'opacity=".92"') },
])

// 10 暖色调：橙/黄
make('10-暖色调', [
  { shape: CARD, ...R(-22), fill: ['#ff5f6d', '#ffb347'], content: recDot(385, 330, 40) },
  { shape: CARD, ...R(-8), fill: ['#ffd166', '#ff9f43'], content: corners(345, 290, 470, 415, 44, 22) },
  { shape: CARD, ...R(8), fill: ['#fff3e0', '#ffe0cc', .4, .2], content: text(512, 520, 260, '文') },
])
// 定稿：02 右倾紫调。大图版 + 去掉卡面图案、描边加粗、无投影顶满边的小尺寸版（任务栏 / 托盘 / ≤48px）
// 扇形角度比 02 原稿收小（22/8/-8 → 16/5/-7），包围盒更接近正方形，任务栏里显得更大
{
  const dir = path.join(__dirname, '..', 'final'); fs.mkdirSync(dir, { recursive: true })
  const cards = small => [
    { shape: CARD, ...R(22), fill: ['#8b5cff', '#4f7cff', .92, .92], content: small ? '' : recDot(640, 330, 40) },
    { shape: CARD, ...R(5), fill: ['#ff5fa2', '#b45cff', .92, .92], content: small ? '' : corners(555, 290, 680, 415, 44, 22) },
    { shape: CARD, ...R(-7), fill: small ? ['#ffffff', '#e8eeff', .6, .35] : FROST, content: text(512, 520, 260, '译') },
  ]
  make('icon', cards(false), { outline: true, dir, pad: 1.08 })
  make('icon-small', cards(true), { outline: true, rim: 16, dir, pad: 1.035, shadow: false })
}
console.log('ok')
