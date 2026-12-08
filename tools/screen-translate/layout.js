// 纯函数：OCR 行 → 该不该翻 → 合并成段落块。没有 Electron 依赖，方便单测。

const CJK = /[㐀-鿿豈-﫿぀-ヿ가-힯]/g;

function shouldTranslate(s) {
  const t = s.trim();
  const letters = (t.match(/[A-Za-z]/g) || []).length;
  if (letters < 3) return false;                                  // 数字、符号、单个字母
  const cjk = (t.match(CJK) || []).length;
  if (cjk > 0 && cjk >= letters / 4) return false;                // 主体已经是中文
  if (!/\s/.test(t) && /[\/\\]|:\/\/|\.\w{2,4}$|^[\w.-]+\.(com|net|org|cn|io)\b/i.test(t)) return false; // 路径、网址、文件名
  if (!/\s/.test(t) && /[a-z][A-Z]|_/.test(t) && !/^[A-Z][a-z]+$/.test(t)) return false; // camelCase / snake_case 标识符
  return true;
}

// 相邻行满足「左对齐、字高相近、行距正常、水平有重叠」就并成一段一起翻：
// 按行翻会把一句话劈成几截，译文语序全乱。
const LIST_ITEM = /^\s*(\[\w{1,3}\]|\(\w{1,3}\)|[-•*·▪►]|\d{1,2}[.)、])\s/;

// Windows OCR 会把同一水平线上隔得很远的几块字认成一行（导航栏 "Home News Sport ..."、"2 hrs ago | Europe"），
// 整行一起翻、一起排，译文就挤成一团、和原来的各项对不上。行里带了词位置（ws: [{ s, x, w }]）时，
// 词和词的空隙超过 0.9 个字号（正常词间距约 0.3）就切成几段。
function splitLine(l) {
  if (!Array.isArray(l.ws) || l.ws.length < 2) return [l];   // PowerShell 单元素数组可能被序列化成对象
  const em = lineMetrics(l).em;
  const segs = [[l.ws[0]]];
  for (let i = 1; i < l.ws.length; i++) {
    const p = l.ws[i - 1], w = l.ws[i];
    // inkBefore：调用方查过原图，这段空隙里其实有字（OCR 漏认了一个词，比如 "25-year-old"），不能当分栏切开
    if (w.x - (p.x + p.w) > em * 0.9 && !w.inkBefore) segs.push([w]); else segs[segs.length - 1].push(w);
  }
  if (segs.length === 1) return [l];
  return segs.map(ws => {
    const x = ws[0].x, r = ws[ws.length - 1].x + ws[ws.length - 1].w;
    return { ...l, s: ws.map(w => w.s).join(' '), x, w: r - x, ws };
  });
}

// 反过来：Windows OCR 也会把一行连贯的字从词距稍大的地方劈成几行（等宽终端字体常见：
// "…your own code," | "a well-known open source project," | "or work from your"），各自成块就没法和下一行并成一句。
// 同一水平线上、左右挨着（空隙不超过 splitLine 的切分阈值 0.9 字号）的先接回一行。
function joinRow(lines) {
  const ls = lines.slice().sort((a, b) => a.x - b.x);
  const out = [];
  for (const l of ls) {
    const em = lineMetrics(l).em;
    const p = out.find(o => {
      const vo = Math.min(o.y + o.h, l.y + l.h) - Math.max(o.y, l.y);
      const gap = l.x - (o.x + o.w);
      return vo >= Math.min(o.h, l.h) * 0.5 && gap >= -2 && gap <= Math.max(em, lineMetrics(o).em) * 0.9;
    });
    if (!p) { out.push({ ...l, ids: lineIds(l) }); continue; }
    const x = p.x, y = Math.min(p.y, l.y), r = l.x + l.w, b = Math.max(p.y + p.h, l.y + l.h);
    const ws = Array.isArray(p.ws) && Array.isArray(l.ws) ? p.ws.concat(l.ws) : undefined;
    const ids = lineIds(p).concat(lineIds(l)).filter((id, i, a) => a.indexOf(id) === i);
    if (p.placeId && p.placeId !== l.placeId) delete p.placeId;
    Object.assign(p, { s: p.s.trim() + ' ' + l.s.trim(), x, y, w: r - x, h: b - y, ws, ids });
  }
  return out;
}

function groupLines(lines) {
  const ls = joinRow(lines).flatMap(splitLine).filter(l => shouldTranslate(l.s)).sort((a, b) => a.y - b.y || a.x - b.x);
  const mets = new Map(ls.map(l => [l, lineMetrics(l)]));
  const em = new Map(ls.map(l => [l, mets.get(l).em])), mid = new Map(ls.map(l => [l, mets.get(l).mid]));
  const used = new Array(ls.length).fill(false);
  const blocks = [];
  for (let i = 0; i < ls.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const grp = [ls[i]];
    let last = ls[i];
    for (let j = i + 1; j < ls.length; j++) {
      if (used[j]) continue;
      const b = ls[j];
      // 字号用 lineMetrics 换算后的 em 比：原始框高随字母变（有没有 b/d/g/y），标题和正文、正文和"2 hrs ago"分不开
      const ea = em.get(last), eb = em.get(b), e = Math.max(ea, eb);
      const gap = b.y - (last.y + last.h);
      if (gap > e * 1.0) break;                          // 已按 y 排序，再往下只会更远
      if (gap < -e * 0.3) continue;                      // 同一水平线上的另一列
      if (Math.abs(ea - eb) > e * 0.15) continue;        // 字号差 15% 以上：标题 / 正文 / 时间来源各成一段
      if (Math.abs(b.x - grp[0].x) > e * 1.6) continue;  // 首行前面带 ▶ 之类图标会缩进一点
      // 段内行距是固定的：已经有两行定下行距后，新一行离上一行比这个行距远 25% 以上就是另一段（正文后面的"2 hrs ago | Europe"）
      if (grp.length >= 2) {
        const p0 = mid.get(grp[1]) - mid.get(grp[0]);
        if (mid.get(b) - mid.get(last) > p0 * 1.25) continue;
      }
      const overlap = Math.min(last.x + last.w, b.x + b.w) - Math.max(last.x, b.x);
      if (overlap <= 0) continue;
      // 上一行明显比下一行短 → 段落在上一行就结束了（段尾行才会短）。
      // 挡住菜单栏并进下面的正文、短列表项并进长列表项。
      if (last.w < b.w * 0.75) continue;               // 0.6 太松：标题末行（"Ukraine's capital Kyiv"）会接上正文
      // 以列表标记开头的行（[1] / (a) / - / • / 1.）是新的一项，不接在上一行后面
      if (LIST_ITEM.test(b.s)) continue;
      used[j] = true; grp.push(b); last = b;
    }
    blocks.push(makeBlock(grp));
  }
  evenRows(blocks);
  return blocks;
}

// OCR 的行框是贴着笔画的，高度随字母变：同一个 20px 字号，"use some more" 只有 x 高（10px），
// "Title Text" 是大写高（15px），"quick jumps" 从顶到下伸部（20px）。直接拿框高当字号，译文就忽大忽小。
// 按这行有没有高字母 / 下伸字母换算回字号（em）。比例是 Segoe UI / Consolas 实测。
// 括号、竖线从上伸部一直到下伸部，算两头都有（"team). If not…" 没有 g/p/y，按只有高字母算会把字号放大 40%，和上一行并不了段）
const ASC = /[A-Zbdfhklt0-9!?()\[\]{}\/|'"#$%&@]/, DESC = /[gjpqy()\[\]{}|]/;
function lineMetrics(l) {
  const t = l.s.replace(/\s+/g, '');
  const a = ASC.test(t), d = DESC.test(t);
  // 全小写无升/降部时，OCR 框往往已接近整行高（含内边距），再用 0.5 会把 8 号字放大到 ~30。
  // 无 sure 时限制相对框高的放大倍数。
  const ratio = a && d ? 1.0 : a ? 0.72 : d ? 0.75 : 1.0;
  let em = l.h / ratio;
  if (!(a && d)) {
    const cap = l.h * 1.35; // 框比墨迹略松最多放大 35%，避免数倍膨胀
    if (em > cap) em = cap;
  }
  const base = l.y + l.h - (d ? 0.22 * em : 0);        // 基线
  return { em, mid: base - 0.35 * em, sure: a && d, ratio };  // sure：框从顶到下伸部 ≈ 整个字号
}

/** overlay 用的最终字号：贴近原文 em，不用 10px 地板 */
function displayFontSize(em) {
  if (!(em > 0)) return 1;
  return Math.min(48, Math.max(1, em * 0.95));
}

// 同一水平线上的单行块（导航栏、工具栏、按钮一排）基本是同一种字，但小字的 OCR 框差一两像素，
// 单个词换算出的字号就会跳（"Home" 15、"Sport" 11），译文一排大小不一。中线差 < 0.3 字号、原始框高差 ≤ 2px 的
// 归成一排，字号统一取中位数，行距跟着按比例改。
function evenRows(blocks) {
  const singles = blocks.filter(b => b.n === 1).sort((a, b) => a.mid0 - b.mid0);
  const used = new Set();
  for (const a of singles) {
    if (used.has(a)) continue;
    const row = singles.filter(b => !used.has(b) && Math.abs(b.mid0 - a.mid0) < a.lh * 0.3 && Math.abs(b.h - a.h) <= 2);
    row.forEach(b => used.add(b));
    if (row.length < 2) continue;
    // 优先用 sure 的（Sport、Technology）：只有大写的 "Home" 框高 / 0.72，小字时框边多一两像素就被放大成 15
    const src = row.some(b => b.sure) ? row.filter(b => b.sure) : row;
    const ems = src.map(b => b.lh).sort((p, q) => p - q), m = ems[ems.length >> 1];
    for (const b of row) { b.pitch = b.pitch * m / b.lh; b.lh = m; }
  }
}

function lineIds(l) {
  const out = [];
  if (Array.isArray(l.ids)) for (const id of l.ids) if (id != null && !out.includes(id)) out.push(id);
  if (l.id != null && !out.includes(l.id)) out.push(l.id);
  return out;
}

function sharedPlaceId(grp) {
  const p = grp[0] && grp[0].placeId;
  if (!p) return undefined;
  for (const l of grp) if (l.placeId !== p) return undefined;
  return p;
}

function makeBlock(grp) {
  let text = '';
  for (const l of grp) {
    const s = l.s.trim();
    if (!text) text = s;
    else if (/[A-Za-z]-$/.test(text)) text = text.slice(0, -1) + s;   // 行尾连字符断词
    else text += ' ' + s;
  }
  text = text.replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1');     // OCR 常在标点前多识别一个空格
  const x = Math.min(...grp.map(l => l.x)), y = Math.min(...grp.map(l => l.y));
  const r = Math.max(...grp.map(l => l.x + l.w)), b = Math.max(...grp.map(l => l.y + l.h));
  // lh = 估出来的原文字号（各行中位数）；pitch = 行距（行中线到行中线）；mid0 = 第一行中线
  const ms = grp.map(lineMetrics);
  const ems = ms.map(m => m.em).sort((p, q) => p - q);
  const lh = ems[ems.length >> 1];
  const n = grp.length;
  const pitch = n > 1 ? Math.max(lh * 1.05, (ms[n - 1].mid - ms[0].mid) / (n - 1)) : lh * 1.3;
  const ids = [];
  for (const l of grp) for (const id of lineIds(l)) if (!ids.includes(id)) ids.push(id);
  return {
    text, x, y, w: r - x, h: b - y, lh, pitch, mid0: ms[0].mid, n,
    sure: ms.every(m => m.sure), bg: grp[0].bg, fg: grp[0].fg,
    ids, placeId: sharedPlaceId(grp), follows: grp.some(l => l.follows) || undefined,
  };
}

module.exports = { shouldTranslate, groupLines, lineMetrics, displayFontSize, splitLine, joinRow };
