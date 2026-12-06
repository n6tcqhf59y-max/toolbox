// 屏幕翻译：鼠标优先 —— 纯函数，方便单测，无 Electron 依赖。

/** Electron 屏幕 DIP 光标 → 与 OCR 行/块同一套物理像素（相对主屏捕获原点） */
function cursorToPhysical(cursor, displayBounds, scaleFactor) {
  const sf = scaleFactor || 1;
  const bx = displayBounds && displayBounds.x != null ? displayBounds.x : 0;
  const by = displayBounds && displayBounds.y != null ? displayBounds.y : 0;
  return {
    x: (cursor.x - bx) * sf,
    y: (cursor.y - by) * sf,
  };
}

/** 点到轴对齐矩形的欧氏距离；在框内为 0 */
function distToRect(px, py, b) {
  const dx = Math.max(b.x - px, 0, px - (b.x + b.w));
  const dy = Math.max(b.y - py, 0, py - (b.y + b.h));
  return Math.hypot(dx, dy);
}

/**
 * 找光标所在 / 紧贴的段落块。
 * pad：允许偏出框的最大物理像素；默认 16。
 * 优先框内；否则在 pad 内取最近一块。
 */
function findBlockAt(blocks, px, py, pad) {
  if (!blocks || !blocks.length) return null;
  const p = pad == null ? 16 : pad;
  let inside = null, insideArea = Infinity;
  for (const b of blocks) {
    if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
      const area = b.w * b.h;
      if (area < insideArea) { inside = b; insideArea = area; }
    }
  }
  if (inside) return inside;
  let best = null, bestD = Infinity;
  for (const b of blocks) {
    const d = distToRect(px, py, b);
    if (d <= p && d < bestD) { best = b; bestD = d; }
  }
  return best;
}

/** 队列插队：满足 pred 的项整组挪到队头，两组内部相对顺序不变 */
function prioritizeQueue(queue, pred) {
  if (!queue || !queue.length) return queue ? queue.slice() : [];
  const hi = [], lo = [];
  for (const item of queue) (pred(item) ? hi : lo).push(item);
  return hi.concat(lo);
}

/** OCR 横条是否盖住物理 Y（半开区间 [y0, y1)） */
function rangeCoversY(range, py) {
  return range && py >= range.y0 && py < range.y1;
}

module.exports = {
  cursorToPhysical,
  distToRect,
  findBlockAt,
  prioritizeQueue,
  rangeCoversY,
};
