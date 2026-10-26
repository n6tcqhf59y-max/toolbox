// 把 PaddleOCR 的行整理成"区域"：划选、双击、高亮都按区域来。
//
//   1. 切：一行里的字如果落在两个不同的桌面图标名框里（并排的两个图标名常被检测连成一条），按图标切开。
//   2. 并：同一个图标名的两行（名字太长折行）并成一个区域；其余的行，上下挨得近、左右有重叠、
//      字高差不多的也并起来（一段话、一个按钮的两行字）。
//   3. 区域按阅读顺序排：先按纵向分带，带内从左到右；区域内一行一行。
//
// 输入坐标都是物理像素、相对这块屏左上角：
//   lines = PaddleOCR 结果 [{ box, text, chars:[{ s, x, w }] }]
//   icons = 这块屏上没被窗口挡住的桌面图标名 [{ name, x, y, width, height }]
// 输出 { lines: [{ lang, box, words:[{ s, x, y, w, h }], b }], blocks: [{ box, full }] }
//   b = 所属区域下标；full = 区域对应桌面图标的完整名字（桌面上显示的是截断的"Claude Code 安..."）

const CJK = /[⺀-鿿豈-﫿　-〿＀-￯]/

function bboxOf(rs) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const r of rs) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h) }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

// 这段识别出的字和图标名对得上吗（截断、识别错几个字都算）：一半以上的字在名字里出现过
function looksLike(text, name) {
  const t = text.replace(/[\s.…]/g, '').toLowerCase(), n = name.toLowerCase()
  if (!t) return false
  let hit = 0
  for (const c of t) if (n.includes(c)) hit++
  return hit / t.length >= 0.5
}

function iconAt(icons, x, y) {
  const P = 3
  for (let i = 0; i < icons.length; i++) {
    const r = icons[i]
    if (x >= r.x - P && x <= r.x + r.width + P && y >= r.y - P && y <= r.y + r.height + P) return i
  }
  return -1
}

// 一行 → 按图标切成若干段，每段 { chars, icon }
function splitByIcons(line, icons) {
  const cy = line.box.y + line.box.h / 2
  const tagged = line.chars.map((c) => ({ c, i: iconAt(icons, c.x + c.w / 2, cy) }))
  const runs = []
  for (const t of tagged) {
    const last = runs[runs.length - 1]
    if (last && last.icon === t.i) last.chars.push(t.c)
    else runs.push({ icon: t.i, chars: [t.c] })
  }
  // 段和图标名对不上（比如图标被别的东西盖住、只是位置巧合）就不认这个图标
  for (const r of runs) if (r.icon >= 0 && !looksLike(r.chars.map((c) => c.s).join(''), icons[r.icon].name)) r.icon = -1
  // 夹在图标名旁边、没落进任何图标框的一两个字（多半是框边上的字或省略号），归到相邻的图标段
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k]
    if (r.icon >= 0 || r.chars.filter((c) => !/^[\s.…]$/.test(c.s)).length > 2) continue
    const nb = (runs[k - 1] && runs[k - 1].icon >= 0) ? runs[k - 1] : (runs[k + 1] && runs[k + 1].icon >= 0) ? runs[k + 1] : null
    if (nb) r.icon = nb.icon
  }
  // 同一图标 / 都认不出图标的相邻段重新合回去
  const out = []
  for (const r of runs) {
    const last = out[out.length - 1]
    if (last && last.icon === r.icon) last.chars.push(...r.chars); else out.push(r)
  }
  return out
}

// 字 → 词：汉字一个字一个词；连续的非汉字（英文、数字）成一个词；空格断开。
// 识别偶尔漏掉单词间的空格（字距紧的字体），整行就成了一个"词"：相邻两字中心距超过这行中位字距 1.75 倍也断开。
// 每个词带 cs = [[字, x, w], ...]，划选按字来。
function toWords(chars, y, h) {
  const solid = chars.filter((c) => !/^\s*$/.test(c.s))
  const mid = (c) => c.x + c.w / 2
  const steps = []
  for (let i = 1; i < solid.length; i++) if (!CJK.test(solid[i].s) && !CJK.test(solid[i - 1].s)) steps.push(mid(solid[i]) - mid(solid[i - 1]))
  steps.sort((a, b) => a - b)
  const pitch = steps.length >= 3 ? steps[steps.length >> 1] : Infinity
  const words = []
  let cur = null, prev = null
  for (const c of chars) {
    if (/^\s*$/.test(c.s)) { cur = null; prev = null; continue }
    if (CJK.test(c.s)) { words.push({ s: c.s, x: c.x, y, w: c.w, h, cs: [[c.s, c.x, c.w]] }); cur = null; prev = c; continue }
    if (cur && prev && mid(c) - mid(prev) > pitch * 1.75) cur = null
    if (cur) { cur.s += c.s; cur.w = c.x + c.w - cur.x; cur.cs.push([c.s, c.x, c.w]) }
    else words.push(cur = { s: c.s, x: c.x, y, w: c.w, h, cs: [[c.s, c.x, c.w]] })
    prev = c
  }
  return words
}

function build(ppLines, icons = []) {
  // 1. 切
  const lines = []
  for (const l of ppLines) {
    const segs = icons.length ? splitByIcons(l, icons) : [{ icon: -1, chars: l.chars }]
    for (const s of segs) {
      const chars = s.chars
      while (chars.length && /^\s*$/.test(chars[0].s)) chars.shift()
      while (chars.length && /^\s*$/.test(chars[chars.length - 1].s)) chars.pop()
      if (!chars.length) continue
      const x0 = segs.length > 1 ? chars[0].x : l.box.x
      const x1 = segs.length > 1 ? chars[chars.length - 1].x + chars[chars.length - 1].w : l.box.x + l.box.w
      const box = { x: x0, y: l.box.y, w: x1 - x0, h: l.box.h }
      const words = toWords(chars, box.y, box.h)
      if (!words.length) continue
      const zh = chars.some((c) => CJK.test(c.s))
      lines.push({ lang: zh ? 'zh' : 'en', box, words, icon: s.icon })
    }
  }

  // 2. 并：并查集
  const parent = lines.map((_, i) => i)
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const union = (a, b) => { parent[find(a)] = find(b) }
  const byIcon = new Map()
  lines.forEach((l, i) => {
    if (l.icon < 0) return
    if (byIcon.has(l.icon)) union(i, byIcon.get(l.icon)); else byIcon.set(l.icon, i)
  })
  for (let i = 0; i < lines.length; i++) {
    for (let j = 0; j < lines.length; j++) {
      if (i === j) continue
      const a = lines[i].box, b = lines[j].box
      if (b.y <= a.y) continue                                   // b 在 a 下面
      if (lines[i].icon >= 0 || lines[j].icon >= 0) continue      // 图标名只按图标并，不和旁边的东西并
      const hMin = Math.min(a.h, b.h), hMax = Math.max(a.h, b.h)
      if (hMax > hMin * 1.5) continue
      const gap = b.y - (a.y + a.h)
      if (gap > hMin * 0.5) continue
      const ov = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      if (ov < Math.min(a.w, b.w) * 0.3) continue
      union(i, j)
    }
  }

  const groups = new Map()
  lines.forEach((l, i) => {
    const r = find(i)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(l)
  })
  let blocks = [...groups.values()].map((ls) => {
    ls.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    const icon = ls.find((l) => l.icon >= 0)
    return { lines: ls, box: bboxOf(ls.map((l) => l.box)), full: icon ? icons[icon.icon].name : '' }
  })

  // 3. 阅读顺序：按区域第一行的中线分带
  blocks.sort((a, b) => (a.lines[0].box.y + a.lines[0].box.h / 2) - (b.lines[0].box.y + b.lines[0].box.h / 2))
  const rows = []
  for (const bl of blocks) {
    const f = bl.lines[0].box, cy = f.y + f.h / 2
    const row = rows.find((r) => Math.abs(r.cy - cy) < Math.min(r.h, f.h) / 2)
    if (row) row.items.push(bl); else rows.push({ cy, h: f.h, items: [bl] })
  }
  blocks = rows.flatMap((r) => r.items.sort((a, b) => a.box.x - b.box.x))

  const outLines = []
  blocks.forEach((bl, bi) => { for (const l of bl.lines) outLines.push({ lang: l.lang, box: l.box, words: l.words, b: bi }) })
  return { lines: outLines, blocks: blocks.map((bl) => ({ box: bl.box, full: bl.full })) }
}

module.exports = { build }
