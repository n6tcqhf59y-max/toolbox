// 生成 10 个图标候选 SVG：node gen.js
const fs = require('fs')
const path = require('path')

const FONT = `font-family="Microsoft YaHei UI, Microsoft YaHei, Segoe UI, sans-serif" font-weight="700"`

const COMMON = `
<filter id="frost" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="26"/></filter>
<filter id="soft" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="16"/></filter>
<filter id="drop" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="16" stdDeviation="20" flood-color="#070b24" flood-opacity=".38"/></filter>
<filter id="glyph" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#0a0f30" flood-opacity=".35"/></filter>
<linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".5" stop-color="#fff" stop-opacity=".22"/><stop offset="1" stop-color="#fff" stop-opacity=".55"/></linearGradient>
<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".42"/><stop offset=".48" stop-color="#fff" stop-opacity=".1"/><stop offset="1" stop-color="#fff" stop-opacity=".04"/></linearGradient>
<clipPath id="plateClip"><rect x="64" y="64" width="896" height="896" rx="208"/></clipPath>
`

function make(name, { bg, blobs, content, defs = '' }) {
  const [c1, c2] = bg
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1024 1024" width="1024" height="1024">
<defs>${COMMON}
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>
<g id="scene"><rect x="0" y="0" width="1024" height="1024" fill="url(#bg)"/>${blobs}</g>
${defs}
</defs>
<rect x="64" y="64" width="896" height="896" rx="208" fill="url(#bg)" filter="url(#drop)"/>
<g clip-path="url(#plateClip)">
<use href="#scene"/>
${content}
</g>
<rect x="66" y="66" width="892" height="892" rx="206" fill="none" stroke="#fff" stroke-opacity=".28" stroke-width="4"/>
</svg>`
  fs.writeFileSync(path.join(__dirname, name + '.svg'), svg)
}

// 一块毛玻璃：身后内容（behind）模糊 + 白色薄雾 + 顶部高光 + 描边
let gid = 0
function glass(shape, { behind = 'scene', tint = '#fff', op = 0.16, rim = 5, shadow = false, inv = '' } = {}) {
  // inv：玻璃处于变换组里时，把身后内容反变换回来，免得模糊背景跟着转歪
  const id = 'g' + ++gid
  return `
<clipPath id="${id}">${shape}</clipPath>
${shadow ? `<g fill="#050a26" opacity=".28" filter="url(#soft)" transform="translate(0 22)">${shape}</g>` : ''}
<g clip-path="url(#${id})"><g filter="url(#frost)"><use href="#${behind}" transform="${inv}"/></g><g fill="${tint}" fill-opacity="${op}">${shape}</g><g fill="url(#sheen)">${shape}</g></g>
<g fill="none" stroke="url(#rim)" stroke-width="${rim}">${shape}</g>`
}

const circle = (cx, cy, r, fill, op = 1) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" opacity="${op}"/>`
const text = (x, y, size, s, fill = '#fff', extra = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" ${FONT} fill="${fill}" text-anchor="middle" dominant-baseline="central" ${extra}>${s}</text>`
// 截图取景框的四个角
function corners(x1, y1, x2, y2, len, w, color = '#fff') {
  const p = [
    `M${x1} ${y1 + len}V${y1}H${x1 + len}`, `M${x2 - len} ${y1}H${x2}V${y1 + len}`,
    `M${x2} ${y2 - len}V${y2}H${x2 - len}`, `M${x1 + len} ${y2}H${x1}V${y2 - len}`,
  ].join('')
  return `<path d="${p}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`
}
const rrect = (x1, y1, x2, y2, r) => `<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="${r}"/>`
// 带尾巴的对话气泡；tail = 'left' | 'right'
function bubble(x1, y1, x2, y2, r, tail) {
  const t = tail === 'left'
    ? `H${x1 + r + 120}L${x1 + 30} ${y2 + 100}L${x1 + r + 20} ${y2}`
    : `H${x2 - r - 20}L${x2 - 30} ${y2 + 100}L${x2 - r - 120} ${y2}`
  return `<path d="M${x1 + r} ${y1}H${x2 - r}A${r} ${r} 0 0 1 ${x2} ${y1 + r}V${y2 - r}A${r} ${r} 0 0 1 ${x2 - r} ${y2}${t}H${x1 + r}A${r} ${r} 0 0 1 ${x1} ${y2 - r}V${y1 + r}A${r} ${r} 0 0 1 ${x1 + r} ${y1}Z"/>`
}
const recDot = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r + r * 0.45}" fill="none" stroke="#fff" stroke-width="${r * 0.22}"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="#ff4d5e"/>`

// ---------------------------------------------------------------- 01 玻璃工具箱
{
  const tools = `
<g transform="rotate(-14 360 420)">${bubble(250, 200, 470, 400, 60, 'left').replace('<path', '<path fill="#34d399"')}${text(360, 300, 150, '文')}</g>
<g transform="rotate(12 660 400)"><rect x="560" y="230" width="210" height="260" rx="30" fill="#3b82f6"/>${corners(595, 265, 735, 405, 50, 26)}</g>`
  make('01-玻璃工具箱', {
    bg: ['#1c2152', '#2d1a60'],
    blobs: circle(250, 820, 200, '#ff4fa3', .9) + circle(800, 820, 190, '#ffb830', .9) + tools,
    content: glass(rrect(170, 470, 854, 830, 80), { op: .14 }) +
      `<rect x="430" y="440" width="164" height="80" rx="24" fill="#fff" fill-opacity=".85"/>` +
      `<path d="M230 590H794" stroke="#fff" stroke-opacity=".35" stroke-width="6"/>`,
  })
}

// ---------------------------------------------------------------- 02 叠层玻璃卡
{
  gid = 100
  const card = rrect(292, 250, 732, 810, 72)
  const back = `<g transform="rotate(-24 512 1000)">${glass(card, { tint: '#ffd6f0', op: .2, shadow: true, inv: 'rotate(24 512 1000)' })}${recDot(390, 350, 44)}</g>`
  const mid = `<g transform="rotate(-10 512 1000)">${glass(card, { behind: 'L1', tint: '#d6f6ff', op: .18, shadow: true, inv: 'rotate(10 512 1000)' })}${corners(350, 310, 480, 440, 46, 22)}</g>`
  const front = `<g transform="rotate(6 512 1000)">${glass(card, { behind: 'L2', op: .2, shadow: true, inv: 'rotate(-6 512 1000)' })}${text(512, 470, 200, '文')}${text(512, 650, 150, 'A', '#fff', 'opacity=".9"')}</g>`
  make('02-叠层玻璃卡', {
    bg: ['#5b7cff', '#b45cff'],
    blobs: circle(230, 780, 230, '#ff7eb6') + circle(820, 250, 210, '#4ff0ff') + circle(820, 820, 150, '#ffe066', .9),
    content: `<g id="L2"><g id="L1">${back}</g>${mid}</g>${front}`,
  })
}

// ---------------------------------------------------------------- 03 取景框 + 译
make('03-取景框译', {
  bg: ['#10b7c8', '#2b56ff'],
  blobs: circle(330, 330, 210, '#7cf7d4') + circle(720, 720, 230, '#7b5cff') + circle(760, 300, 120, '#ffe27a', .8),
  content: corners(170, 170, 854, 854, 150, 54) + glass(rrect(292, 292, 732, 732, 100), { op: .18, shadow: true }) +
    `<g filter="url(#glyph)">${text(512, 505, 280, '译')}</g>`,
})

// ---------------------------------------------------------------- 04 四宫格面板
{
  const a = [150, 494], b = [530, 874]
  make('04-四宫格', {
    bg: ['#141a36', '#241848'],
    blobs: circle(300, 300, 190, '#3aa0ff') + circle(730, 300, 180, '#ff5fa2') + circle(300, 730, 180, '#33e0a1') + circle(730, 730, 190, '#ffb23f'),
    content:
      glass(rrect(a[0], a[0], a[1], a[1], 84)) + glass(rrect(b[0], a[0], b[1], a[1], 84)) +
      glass(rrect(a[0], b[0], a[1], b[1], 84)) + glass(rrect(b[0], b[0], b[1], b[1], 84)) +
      `<g filter="url(#glyph)">${text(322, 322, 190, '文')}${corners(620, 240, 784, 404, 60, 30)}${recDot(322, 702, 58)}${text(702, 704, 118, 'GIF')}</g>`,
  })
}

// ---------------------------------------------------------------- 05 棱镜折射
{
  const rays = ['#ff5a5a', '#ffa53a', '#ffe14a', '#4be07a', '#3ab8ff', '#8b6bff']
    .map((c, i) => `<path d="M640 560L960 ${420 + i * 70}" stroke="${c}" stroke-width="34" stroke-linecap="round"/>`).join('')
  const prism = `<path d="M512 210L832 770Q840 790 818 790H206Q184 790 192 770Z"/>`
  make('05-棱镜折射', {
    bg: ['#0e1433', '#232058'],
    blobs: circle(512, 540, 230, '#6a5cff', .55) + `<path d="M64 640L400 540" stroke="#fff" stroke-width="34" stroke-linecap="round"/>` + rays,
    content: glass(prism, { op: .14, rim: 7 }) + `<g filter="url(#glyph)">${text(512, 610, 170, '文', '#fff', 'opacity=".95"')}</g>`,
  })
}

// ---------------------------------------------------------------- 06 双气泡
{
  gid = 600
  const A = bubble(160, 180, 620, 560, 110, 'left')
  const B = bubble(404, 420, 864, 790, 110, 'right')
  make('06-双气泡', {
    bg: ['#ff9966', '#ff4f9a'],
    blobs: circle(300, 300, 200, '#ffd36e') + circle(770, 780, 220, '#7a5cff') + circle(820, 240, 120, '#5ff0ff', .8),
    content: `<g id="L1">${glass(A, { op: .18, shadow: true })}${text(360, 370, 230, 'A')}</g>` +
      glass(B, { behind: 'L1', op: .2, shadow: true }) + `<g filter="url(#glyph)">${text(634, 605, 220, '文')}</g>`,
  })
}

// ---------------------------------------------------------------- 07 放大镜
{
  const lines = [0, 1, 2, 3, 4, 5].map(i => `<rect x="150" y="${210 + i * 110}" width="${[640, 720, 560, 700, 600, 480][i]}" height="44" rx="22" fill="#fff" opacity=".45"/>`).join('')
  const lens = `<circle cx="450" cy="450" r="250"/>`
  make('07-放大镜', {
    bg: ['#3a7bff', '#5a37e6'],
    blobs: circle(820, 250, 170, '#4ff0ff', .7) + circle(250, 820, 200, '#ff79c6', .7) + lines,
    defs: `<clipPath id="lensClip">${lens}</clipPath>`,
    content:
      `<path d="M626 626L820 820" stroke="#0b1240" stroke-opacity=".3" stroke-width="110" stroke-linecap="round" transform="translate(0 16)" filter="url(#soft)"/>` +
      `<path d="M626 626L820 820" stroke="#fff" stroke-width="96" stroke-linecap="round"/>` +
      `<path d="M626 626L820 820" stroke="#dfe6ff" stroke-width="56" stroke-linecap="round"/>` +
      glass(lens, { op: .3, rim: 12 }) +
      `<g clip-path="url(#lensClip)"><rect x="200" y="200" width="500" height="500" fill="#fff" opacity=".35"/>${text(450, 450, 230, '文A', '#2b3fbf')}</g>` +
      `<circle cx="450" cy="450" r="250" fill="none" stroke="#fff" stroke-width="30"/>`,
  })
}

// ---------------------------------------------------------------- 08 玻璃立方
{
  const top = `<path d="M512 250L752 390L512 530L272 390Z"/>`
  const left = `<path d="M272 390L512 530V810L272 670Z"/>`
  const right = `<path d="M512 530L752 390V670L512 810Z"/>`
  // 面内坐标 0..277（棱长），用仿射矩阵贴到各面
  const mL = 'matrix(0.866 0.5 0 1.01 272 390)', mR = 'matrix(0.866 -0.5 0 1.01 512 530)', mT = 'matrix(0.866 0.5 -0.866 0.5 512 250)'
  make('08-玻璃立方', {
    bg: ['#262d7a', '#10163c'],
    blobs: circle(330, 700, 200, '#27d3ff', .85) + circle(720, 680, 200, '#b45cff', .85) + circle(520, 300, 170, '#ff6fae', .8),
    content: `<ellipse cx="512" cy="860" rx="260" ry="40" fill="#000" opacity=".3" filter="url(#soft)"/>` +
      glass(left, { tint: '#bff4ff', op: .18 }) + glass(right, { tint: '#e6d2ff', op: .14 }) + glass(top, { op: .3 }) +
      `<g transform="${mL}">${corners(70, 70, 207, 207, 50, 24)}</g>` +
      `<g transform="${mR}">${recDot(138, 138, 48)}</g>` +
      `<g transform="${mT}"><path d="M138 40Q152 124 236 138Q152 152 138 236Q124 152 40 138Q124 124 138 40Z" fill="#fff"/></g>`,
  })
}

// ---------------------------------------------------------------- 09 光圈
{
  const cx = 512, cy = 512, R = 330, h = 120
  const H = [...Array(6)].map((_, i) => { const a = (i * 60 - 90) * Math.PI / 180; return [cx + h * Math.cos(a), cy + h * Math.sin(a)] })
  // 六边形第 i 条边向前延长到外圆
  const ext = i => {
    const [x0, y0] = H[i], [x1, y1] = H[(i + 1) % 6]
    const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L
    const fx = x1 - cx, fy = y1 - cy, b = fx * ux + fy * uy, c = fx * fx + fy * fy - R * R
    const t = -b + Math.sqrt(b * b - c)
    return [x1 + ux * t, y1 + uy * t]
  }
  const hues = ['#ff6b8a', '#ffb347', '#ffe45c', '#4fe39a', '#46b8ff', '#9a7bff']
  let blades = ''
  for (let i = 0; i < 6; i++) {
    const p1 = H[(i + 1) % 6], e1 = ext(i), e2 = ext((i + 1) % 6), p2 = H[(i + 2) % 6]
    const d = `<path d="M${p1}L${e1}A${R} ${R} 0 0 1 ${e2}L${p2}Z"/>`.replace(/,/g, ' ')
    blades += glass(d, { tint: hues[i], op: .5, rim: 4 })
  }
  make('09-光圈', {
    bg: ['#0d1b3d', '#1d2a6e'],
    blobs: circle(512, 512, 200, '#ffffff', .5) + circle(300, 300, 160, '#ff5fa2', .7) + circle(730, 720, 170, '#3ad1ff', .7),
    content: `<circle cx="512" cy="512" r="${R + 22}" fill="none" stroke="#fff" stroke-opacity=".85" stroke-width="18"/>` + blades +
      `<g filter="url(#glyph)">${text(512, 516, 150, '文')}</g>`,
  })
}

// ---------------------------------------------------------------- 10 玻璃「工」字
{
  const r = 48
  const gong = `<path d="M${250 + r} 240H${774 - r}A${r} ${r} 0 0 1 774 ${240 + r}V${370 - r}A${r} ${r} 0 0 1 ${774 - r} 370H576V654H${834 - r}A${r} ${r} 0 0 1 834 ${654 + r}V${784 - r}A${r} ${r} 0 0 1 ${834 - r} 784H${190 + r}A${r} ${r} 0 0 1 190 ${784 - r}V${654 + r}A${r} ${r} 0 0 1 ${190 + r} 654H448V370H${250 + r}A${r} ${r} 0 0 1 250 ${370 - r}V${240 + r}A${r} ${r} 0 0 1 ${250 + r} 240Z"/>`
  make('10-玻璃工字', {
    bg: ['#4f7cff', '#a14bff'],
    blobs: circle(260, 300, 190, '#ff6fb5') + circle(780, 330, 170, '#4ff0ff') + circle(520, 800, 200, '#ffd24a') + circle(820, 800, 120, '#7cffb0', .8),
    content: glass(gong, { op: .22, rim: 7, shadow: true }),
  })
}
console.log('ok')
