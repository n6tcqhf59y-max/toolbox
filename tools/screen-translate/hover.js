// 屏幕翻译悬停命中。纯函数，不依赖 Electron：
//   node tools/screen-translate/hover.test.js
//
// 指针只有落在已识别文字的矩形里才有反馈。空白处 hint 和 glow 都是空，
// 不能因为「附近有一段还在翻」就出「正在翻译」。

const HINT = '正在翻译';
const FAIL = '翻译失败';

function hitBlock(blocks, x, y) {
  if (!blocks || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  let best = null;
  let bestArea = Infinity;
  let bestI = -1;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || !(b.w > 0) || !(b.h > 0)) continue;
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    // 含边：贴着文字框的边也算在字上。框外 1px 不算。
    if (x < b.x || y < b.y || x > b.x + b.w || y > b.y + b.h) continue;
    const area = b.w * b.h;
    // 重叠时取更小的一块（字，而不是包住它的大框）。面积一样取后画的。
    if (area < bestArea || (area === bestArea && i > bestI)) {
      best = b;
      bestArea = area;
      bestI = i;
    }
  }
  return best;
}

function failHint(err, same) {
  if (err) return FAIL + '：' + String(err).slice(0, 40);
  if (same) return FAIL + '：无法翻译该标识符';
  return FAIL;
}

// 命中才有环绕走光和提示。空白处 hint、glow 都是空。
// 译好的只走光。还没译完是「正在翻译」。原文原样返回或带错误的是「翻译失败」。
function hoverFeedback(blocks, x, y) {
  const b = hitBlock(blocks, x, y);
  if (!b) return { hint: '', glow: null };
  const glow = { k: b.k, x: b.x, y: b.y, w: b.w, h: b.h };
  let hint = '';
  if (typeof b.hint === 'string') hint = b.hint;
  else if (b.failed) hint = FAIL;
  else if (b.pending) hint = HINT;
  return { hint, glow };
}

// 浮层要画的译文，以及用来做命中的矩形（含还没译完、翻译失败、暂时藏起来的段）。
// 坐标从 OCR 物理像素换成浮层 DIP。失败的段不盖字，只在指针落在这块上时给出 hint。
function blocksForOverlay(blocks, { peek, isStale, keyOf, sf, errorOf } = {}) {
  const s = sf > 0 ? sf : 1;
  const shown = [];
  const hits = [];
  for (const b of blocks || []) {
    const zh = peek(b.text);
    const err = (errorOf && errorOf(b)) || '';
    const stale = !!(isStale && isStale(b));
    const hasZh = zh != null && zh !== '';
    const same = hasZh && zh === b.text;
    const failed = !stale && (!!err || same);
    const pending = !failed && (!hasZh || stale);
    if (!pending && !failed && !hasZh) continue;
    const hit = {
      k: keyOf(b),
      x: b.x / s,
      y: b.y / s,
      w: b.w / s,
      h: b.h / s,
      pending: !!pending,
      failed: !!failed,
      hint: failed ? failHint(err, same) : (pending ? HINT : ''),
    };
    hits.push(hit);
    if (pending || failed) continue;
    shown.push({
      k: hit.k,
      zh,
      x: hit.x,
      y: hit.y,
      w: hit.w,
      h: hit.h,
      lh: b.lh / s,
      pitch: b.pitch / s,
      mid0: b.mid0 / s,
      n: b.n,
      bg: b.bg,
      fg: b.fg,
      src: b.text,
      pending: false,
    });
  }
  return { blocks: shown, hits };
}

module.exports = { HINT, FAIL, hitBlock, hoverFeedback, blocksForOverlay, failHint };
