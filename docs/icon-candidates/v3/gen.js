// 第三轮：照主界面的「一块块玻璃卡片」做图标。node gen.js
const fs = require('fs')
const path = require('path')

const FONT = `font-family="Segoe UI, Microsoft YaHei UI, sans-serif" font-weight="700"`
const COMMON = `
<filter id="frost" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="22"/></filter>
<filter id="blur8" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="8"/></filter>
<filter id="shadow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="20"/></filter>
<filter id="glyph" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="5" stdDeviation="7" flood-color="#1a1030" flood-opacity=".3"/></filter>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".5" stop-color="#fff" stop-opacity=".25"/><stop offset="1" stop-color="#fff" stop-opacity=".6"/></linearGradient>
<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".38"/><stop offset=".45" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="#fff" stop-opacity=".02"/></linearGradient>`

const rr = (x, y, w, h, r) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`
const text = (x, y, size, s, fill = '#fff', extra = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" ${FONT} fill="${fill}" text-anchor="middle" dominant-baseline="central" ${extra}>${s}</text>`

// ---- 工具图标（仿主界面卡片左上角的 emoji），中心 (cx,cy)，s ≈ 图标半宽
const G = {
  film: (cx, cy, s) => {
    const w = s * 2, h = s * 1.5, x = cx - s, y = cy - h / 2
    let holes = ''
    for (let i = 0; i < 4; i++) {
      const hx = x + s * .18 + i * s * .46
      holes += `<rect x="${hx}" y="${y + s * .1}" width="${s * .24}" height="${s * .16}" rx="${s * .04}" fill="#fff"/><rect x="${hx}" y="${y + h - s * .26}" width="${s * .24}" height="${s * .16}" rx="${s * .04}" fill="#fff"/>`
    }
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${s * .18}" fill="#3f51c9"/>${holes}
<rect x="${x + s * .16}" y="${y + s * .38}" width="${s * .78}" height="${h - s * .76}" rx="${s * .06}" fill="#8fc0ff"/><rect x="${cx + s * .06}" y="${y + s * .38}" width="${s * .78}" height="${h - s * .76}" rx="${s * .06}" fill="#8fc0ff"/>`
  },
  clap: (cx, cy, s) => {
    const x = cx - s, w = s * 2
    return `<rect x="${x}" y="${cy - s * .25}" width="${w}" height="${s * 1.15}" rx="${s * .14}" fill="#6b3fb0"/>
<g transform="rotate(-14 ${x} ${cy - s * .3})"><rect x="${x}" y="${cy - s * .72}" width="${w}" height="${s * .42}" rx="${s * .08}" fill="#4a2d80"/>
${[0, 1, 2, 3].map(i => `<path d="M${x + s * (.2 + i * .48)} ${cy - s * .72}h${s * .22}l${-s * .2} ${s * .42}h${-s * .22}z" fill="#fff"/>`).join('')}</g>`
  },
  globe: (cx, cy, s) => `<circle cx="${cx}" cy="${cy}" r="${s}" fill="#5aaefc"/>
<g fill="none" stroke="#fff" stroke-width="${s * .11}"><circle cx="${cx}" cy="${cy}" r="${s * .93}" stroke-opacity=".0"/><ellipse cx="${cx}" cy="${cy}" rx="${s * .42}" ry="${s * .95}"/><path d="M${cx - s * .95} ${cy}H${cx + s * .95}M${cx} ${cy - s * .95}V${cy + s * .95}M${cx - s * .8} ${cy - s * .5}H${cx + s * .8}M${cx - s * .8} ${cy + s * .5}H${cx + s * .8}"/></g>`,
  scissors: (cx, cy, s) => `<g stroke-linecap="round"><path d="M${cx - s * .55} ${cy - s * .95}L${cx + s * .45} ${cy + s * .25}M${cx + s * .55} ${cy - s * .95}L${cx - s * .45} ${cy + s * .25}" stroke="#aab1c2" stroke-width="${s * .22}"/>
<circle cx="${cx - s * .52}" cy="${cy + s * .55}" r="${s * .36}" fill="none" stroke="#ef3b4a" stroke-width="${s * .2}"/><circle cx="${cx + s * .52}" cy="${cy + s * .55}" r="${s * .36}" fill="none" stroke="#ef3b4a" stroke-width="${s * .2}"/></g>`,
  abc: (cx, cy, s) => `<rect x="${cx - s}" y="${cy - s}" width="${s * 2}" height="${s * 2}" rx="${s * .3}" fill="#1597ef"/>${text(cx, cy + s * .02, s * .95, 'abc')}`,
  rec: (cx, cy, s) => `<circle cx="${cx}" cy="${cy}" r="${s}" fill="none" stroke="#fff" stroke-width="${s * .16}"/><circle cx="${cx}" cy="${cy}" r="${s * .66}" fill="#ff4d5e"/>`,
}
// 开关：仿 .tool-switch
const sw = (x, y, w, on = false) => {
  const h = w * .57, k = h * .75
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${on ? '#78b9ff' : '#fff'}" fill-opacity="${on ? .75 : .22}" stroke="#fff" stroke-opacity=".35" stroke-width="3"/>
<circle cx="${on ? x + w - h / 2 : x + h / 2}" cy="${y + h / 2}" r="${k / 2}" fill="#eef1f8"/>`
}
// 卡片下半部的「标题 + 说明」两条文字占位
const lines = (x, y, w, s = 1) => `<rect x="${x}" y="${y}" width="${w * .55}" height="${26 * s}" rx="${13 * s}" fill="#fff" opacity=".9"/><rect x="${x}" y="${y + 50 * s}" width="${w * .8}" height="${18 * s}" rx="${9 * s}" fill="#fff" opacity=".5"/>`
// 仿主界面的整张卡：左上图标、右上开关、下方文字
const cardUI = (x, y, w, g, on = false, withLines = true) =>
  G[g](x + w * .24, y + w * .24, w * .12) + sw(x + w * .62, y + w * .15, w * .24, on) + (withLines ? lines(x + w * .12, y + w * .62, w) : '')

// tiles 从后往前：{ x, y, w, h, r, tint:[c1,c2,a1,a2], content, t, inv }
// bg：有底板时是 [c1,c2] + backdrop（壁纸图案）；没有底板时图标只剩玻璃卡
function make(name, { bg, backdrop = '', tiles, outline = !bg, vb }) {
  let defs = '', acc = bg ? `<g id="L-1"><rect x="64" y="64" width="896" height="896" rx="200" fill="url(#bg)"/><g clip-path="url(#plate)">${backdrop}</g></g>` : ''
  let shadowMask = ''
  tiles.forEach((c, i) => {
    const shape = rr(c.x, c.y, c.w, c.h ?? c.w, c.r ?? c.w * .16)
    const [c1, c2, a1 = .5, a2 = .3] = c.tint || ['#ffffff', '#eaf0ff']
    defs += `<linearGradient id="f${i}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}" stop-opacity="${a1}"/><stop offset="1" stop-color="${c2}" stop-opacity="${a2}"/></linearGradient><clipPath id="c${i}">${shape}</clipPath>`
    shadowMask += `<g transform="${c.t || ''}" fill="#000">${shape}</g>`
    const behind = acc ? `<g filter="url(#frost)"><use href="#L${i - 1}" transform="${c.inv || ''}"/></g>` : ''
    const tile = `<g transform="${c.t || ''}">
<g clip-path="url(#c${i})">${behind}<g fill="url(#f${i})">${shape}</g><g fill="url(#sheen)">${shape}</g></g>
${outline ? `<g fill="none" stroke="#1b2350" stroke-opacity=".28" stroke-width="12">${shape}</g>` : ''}
<g fill="none" stroke="url(#rim)" stroke-width="5">${shape}</g>
<g filter="url(#glyph)">${c.content || ''}</g></g>`
    acc = `<g id="L${i}">${acc}${tile}</g>`
  })
  if (!vb) {
    if (bg) vb = '0 0 1024 1024'
    else { // 无底板：按卡片包围盒取正方形
      const xs = tiles.flatMap(c => [c.x, c.x + c.w]), ys = tiles.flatMap(c => [c.y, c.y + (c.h ?? c.w)])
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), S = Math.max(x1 - x0, y1 - y0) * 1.06
      vb = [(x0 + x1 - S) / 2, (y0 + y1 - S) / 2, S, S].map(Math.round).join(' ')
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="1024" height="1024">
<defs>${COMMON}${defs}
${bg ? `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg[0]}"/><stop offset="1" stop-color="${bg[1]}"/></linearGradient><clipPath id="plate"><rect x="64" y="64" width="896" height="896" rx="200"/></clipPath>` : ''}
<mask id="outside" maskUnits="userSpaceOnUse" x="-600" y="-600" width="2224" height="2224"><rect x="-600" y="-600" width="2224" height="2224" fill="#fff"/>${shadowMask}</mask>
</defs>
${bg ? `<rect x="64" y="84" width="896" height="896" rx="200" fill="#1a1030" opacity=".35" filter="url(#shadow)"/>`
    : `<g mask="url(#outside)"><g filter="url(#shadow)" opacity=".3" transform="translate(0 16)">${shadowMask.replace(/#000/g, '#1a1030')}</g></g>`}
${acc}
${bg ? `<rect x="66" y="66" width="892" height="892" rx="198" fill="none" stroke="#fff" stroke-opacity=".3" stroke-width="4"/>` : ''}
</svg>`
  fs.writeFileSync(path.join(__dirname, name + '.svg'), svg)
}

// 仿主界面的暖色麦穗壁纸：渐变 + 模糊的斜向麦秆 + 一团亮光
const WHEAT = `<circle cx="760" cy="300" r="260" fill="#fff3c4" opacity=".55" filter="url(#frost)"/>` +
  [[180, -20], [330, 10], [640, -30], [860, 20]].map(([x, a]) => `<path d="M${x} 1000Q${x + 40} 600 ${x + 120 + a} 80" stroke="#b9772a" stroke-width="18" fill="none" opacity=".45" filter="url(#blur8)"/>`).join('')
const PASTEL = (c) => [c, '#ffffff', .82, .55]

// 01 四宫格卡片：无底板，2×2 张完整卡片（图标 + 开关 + 文字）
make('01-四宫格卡片', {
  tiles: [[62, 62, 'film'], [522, 62, 'clap'], [62, 522, 'globe'], [522, 522, 'scissors']]
    .map(([x, y, g], i) => ({ x, y, w: 440, tint: PASTEL(['#9fb6ff', '#c9a6ff', '#8fd8ff', '#ffb3a6'][i]), content: cardUI(x, y, 440, g, i === 2) })),
})

// 02 迷你窗口：暖色壁纸底板 + 2×2 玻璃卡，就是缩小的主界面
make('02-迷你窗口', {
  bg: ['#f3be6a', '#d98a33'], backdrop: WHEAT,
  tiles: [[132, 132, 'film'], [532, 132, 'clap'], [132, 532, 'globe'], [532, 532, 'scissors']]
    .map(([x, y, g], i) => ({ x, y, w: 360, tint: ['#fff', '#ffe9c7', .22, .1], content: cardUI(x, y, 360, g, i === 2) })),
})

// 03 单卡特写：一张大玻璃卡
make('03-单卡特写', {
  tiles: [{ x: 112, y: 112, w: 800, r: 150, tint: ['#7fa2ff', '#b57cff', .8, .6], content: G.globe(300, 300, 120) + sw(560, 230, 230, true) + lines(210, 620, 800, 1.6) }],
})

// 04 三卡加一格：底板 + 3 张卡 + 右下「添加工具」虚线格
make('04-三卡加一', {
  bg: ['#f3be6a', '#d98a33'], backdrop: WHEAT,
  tiles: [[132, 132, 'film'], [532, 132, 'globe'], [132, 532, 'scissors']]
    .map(([x, y, g]) => ({ x, y, w: 360, tint: ['#fff', '#ffe9c7', .22, .1], content: G[g](x + 180, y + 180, 88) })),
}) // 虚线格在下面补
{
  const f = path.join(__dirname, '04-三卡加一.svg')
  const add = `<rect x="542" y="542" width="340" height="340" rx="58" fill="#fff" fill-opacity=".12" stroke="#fff" stroke-opacity=".8" stroke-width="10" stroke-dasharray="36 26"/><path d="M712 652V772M652 712H772" stroke="#fff" stroke-width="24" stroke-linecap="round"/>`
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/(<rect x="66" y="66")/, add + '$1'))
}

// 05 彩色玻璃格：无底板，2×2 大图标居中
make('05-彩色玻璃格', {
  tiles: [[62, 62, 'film'], [522, 62, 'rec'], [62, 522, 'globe'], [522, 522, 'scissors']]
    .map(([x, y, g], i) => ({ x, y, w: 440, tint: [['#6d8bff', '#b38cff'], ['#ff7aa8', '#ffb07a'], ['#3fd0e0', '#5b8cff'], ['#ffc46b', '#ff8f6b']][i].concat([.75, .55]), content: G[g](x + 220, y + 220, 120) })),
})

// 06 开关列表：三条横向玻璃条，各带图标和开关
make('06-开关列表', {
  tiles: [['globe', true], ['scissors', false], ['film', false]].map(([g, on], i) => {
    const y = 90 + i * 300
    return { x: 72, y, w: 880, h: 250, r: 70, tint: PASTEL(['#8fd8ff', '#ffb3a6', '#9fb6ff'][i]), content: G[g](200, y + 125, 78) + lines(320, y + 85, 420, 1.3) + sw(760, y + 90, 130, on) }
  }),
})

// 07 九宫格：深色底板 + 3×3 小玻璃格，五格有工具
{
  const gs = ['film', null, 'clap', null, 'globe', null, 'scissors', null, 'abc']
  make('07-九宫格', {
    bg: ['#1d2451', '#2d1b55'],
    backdrop: `<circle cx="300" cy="300" r="220" fill="#4f7cff" opacity=".8"/><circle cx="740" cy="360" r="200" fill="#ff5fa2" opacity=".75"/><circle cx="480" cy="760" r="230" fill="#ffb23f" opacity=".7"/>`,
    tiles: gs.map((g, i) => {
      const x = 152 + (i % 3) * 250, y = 152 + Math.floor(i / 3) * 250
      return { x, y, w: 220, r: 50, tint: ['#fff', '#eaf0ff', g ? .2 : .1, g ? .1 : .04], content: g ? G[g](x + 110, y + 110, 62) : '' }
    }),
  })
}

// 08 暗色窗口：深色底板 + 2×2 卡，图标居中
make('08-暗色窗口', {
  bg: ['#1b2033', '#2c2447'],
  backdrop: `<circle cx="280" cy="320" r="220" fill="#3aa0ff" opacity=".75"/><circle cx="760" cy="280" r="200" fill="#b45cff" opacity=".75"/><circle cx="330" cy="760" r="200" fill="#33e0a1" opacity=".6"/><circle cx="760" cy="760" r="220" fill="#ff8a3d" opacity=".7"/>`,
  tiles: [[132, 132, 'film'], [532, 132, 'clap'], [132, 532, 'globe'], [532, 532, 'scissors']]
    .map(([x, y, g]) => ({ x, y, w: 360, tint: ['#fff', '#eaf0ff', .16, .06], content: G[g](x + 180, y + 180, 92) })),
})

// 09 错叠两卡：后卡彩色，前卡毛玻璃透出后卡
make('09-错叠两卡', {
  tiles: [
    { x: 380, y: 60, w: 580, r: 110, tint: ['#8b5cff', '#ff6fae', .9, .85], content: G.scissors(560, 230, 90) },
    { x: 64, y: 380, w: 580, r: 110, tint: ['#fff', '#e8eeff', .35, .18], content: G.globe(210, 525, 88) + sw(410, 470, 150, true) + lines(140, 770, 580, 1.1) },
  ],
})

// 10 菱形四格：2×2 整体转 45°，图标保持正立
{
  const rot = 'rotate(45 512 512)', inv = 'rotate(-45 512 512)'
  make('10-菱形四格', {
    vb: '-40 -40 1104 1104',
    tiles: [[182, 182, 'film'], [532, 182, 'clap'], [182, 532, 'scissors'], [532, 532, 'globe']]
      .map(([x, y, g], i) => ({ x, y, w: 310, r: 56, t: rot, inv, tint: [['#6d8bff', '#b38cff'], ['#c07bff', '#ff7aa8'], ['#ffc46b', '#ff8f6b'], ['#3fd0e0', '#5b8cff']][i].concat([.78, .58]),
        content: `<g transform="rotate(-45 ${x + 155} ${y + 155})">${G[g](x + 155, y + 155, 82)}</g>` })),
  })
}
console.log('ok')
