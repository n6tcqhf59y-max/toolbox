// 屏幕翻译开着时记住已经译好的段落：原文、译文、位置、稳定身份。
// 屏幕上还在的行跟着滚动走。滚出屏幕的只留译文，不再用旧坐标画回去；
// 再次认出同一句原文时直接用缓存，不再发起翻译。
// 只有用户关掉工具才清空。分辨率变化、识别进程重启不得调用 clear。
//
//   node tools/screen-translate/placement.test.js

function createCache() {
  return { seq: 1, items: [] };
}

function zhOf(cache, text) {
  if (!cache || text == null) return undefined;
  for (const it of cache.items) {
    if (it.text === text && it.zh) return it.zh;
  }
  return undefined;
}

// peek 是翻译器里已经有的结果，不算新的翻译请求。两边都没有才需要 translate。
function needsTranslate(cache, text, peek) {
  if (zhOf(cache, text) !== undefined) return false;
  if (typeof peek === 'function' && peek(text) !== undefined) return false;
  return true;
}

function dist(it, block) {
  const ix = it.x + it.w / 2, iy = it.y + it.h / 2;
  const bx = block.x + block.w / 2, by = block.y + block.h / 2;
  const dx = ix - bx, dy = iy - by;
  return Math.sqrt(dx * dx + dy * dy);
}

// 记下或更新一条已完成的翻译。同一段文字滚动后身份不变。
function remember(cache, block, zh) {
  if (!cache || !block || !block.text) return null;
  if (zh == null || zh === '' || zh === block.text) return null;
  let it = null;
  if (block.placeId) it = cache.items.find(i => i.id === block.placeId) || null;
  if (it && it.text !== block.text) it = null;
  if (!it) {
    const near = Math.max(48, (block.h || 16) * 6);
    let best = null, bestD = Infinity;
    for (const s of cache.items) {
      if (s.text !== block.text) continue;
      const d = dist(s, block);
      if (d <= near && d < bestD) { best = s; bestD = d; }
    }
    it = best;
  }
  if (!it) {
    it = { id: 's' + cache.seq++, text: block.text, zh, follows: false, lineIds: [] };
    cache.items.push(it);
  }
  it.text = block.text;
  it.zh = zh;
  it.x = block.x;
  it.y = block.y;
  it.w = block.w;
  it.h = block.h;
  it.lh = block.lh;
  it.pitch = block.pitch;
  it.mid0 = block.mid0;
  it.n = block.n;
  it.bg = block.bg;
  it.fg = block.fg;
  if (Array.isArray(block.ids) && block.ids.length) it.lineIds = block.ids.slice();
  if (block.follows) it.follows = true;
  block.placeId = it.id;
  return it.id;
}

// 识别进程报了一次内容滚动。ids 是这一帧它真正挪动的行。
// 只挪这些行：上一帧跟过、这一帧没被点名的行留在原地，
// 否则进程漏盯一帧、下一帧又补上整段位移，译文会多走一截。
// 已经滚出屏幕、手里没有对应行的缓存不改坐标。用旧位置画回去会和当前画面叠成一堆。
// 译文还在，再次认出同一句原文时直接用。
function applyLineScroll(lines, cache, dx, dy, ids) {
  if (!cache || (!dx && !dy)) return false;
  const set = new Set(ids || []);
  let marked = false;
  for (const l of lines || []) {
    if (l && set.has(l.id)) marked = true;
  }
  for (const it of cache.items) {
    if ((it.lineIds || []).some(id => set.has(id))) { it.follows = true; marked = true; }
  }
  if (!marked) return false;
  for (const l of lines || []) {
    if (!l || !set.has(l.id)) continue;
    l.follows = true;
    l.x += dx;
    l.y += dy;
    if (Array.isArray(l.ws)) {
      for (const w of l.ws) if (w && typeof w.x === 'number') w.x += dx;
    }
  }
  return true;
}

// 段落坐标跟着这一帧点名的行走。不在这批里的段落不动。
function shiftBlocks(blocks, dx, dy, ids) {
  const set = ids instanceof Set ? ids : new Set(ids || []);
  let moved = false;
  for (const b of blocks || []) {
    if (!(b && (b.ids || []).some(id => set.has(id)))) continue;
    b.follows = true;
    b.x += dx;
    b.y += dy;
    if (typeof b.mid0 === 'number') b.mid0 += dy;
    moved = true;
  }
  return moved;
}

function intersects(it, width, height) {
  return it.w > 0 && it.h > 0 && it.x < width && it.y < height && it.x + it.w > 0 && it.y + it.h > 0;
}

// 识别结果被清掉（显示器变化、进程重启）时，仍在画面里的缓存可以直接画回去。
function blocksInView(cache, width, height) {
  const out = [];
  for (const it of cache.items) {
    if (!it.zh || it.zh === it.text) continue;
    if (!intersects(it, width, height)) continue;
    out.push({
      placeId: it.id,
      text: it.text,
      x: it.x,
      y: it.y,
      w: it.w,
      h: it.h,
      lh: it.lh,
      pitch: it.pitch,
      mid0: it.mid0,
      n: it.n || 1,
      bg: it.bg,
      fg: it.fg,
      ids: (it.lineIds || []).slice(),
      follows: !!it.follows,
    });
  }
  return out;
}

function clear(cache) {
  if (!cache) return;
  cache.seq = 1;
  cache.items.length = 0;
}

// 行框还剩下一半以上在屏幕里，才继续逐帧盯着。滚出去的交给缓存。
function mostlyOn(l, width, height) {
  if (!l || !(l.w > 0) || !(l.h > 0)) return false;
  const x0 = Math.max(0, l.x), y0 = Math.max(0, l.y);
  const x1 = Math.min(width, l.x + l.w), y1 = Math.min(height, l.y + l.h);
  const vis = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  return vis * 2 >= l.w * l.h;
}

// 丢掉已经离开屏幕的行，避免行数随滚动无限涨、主进程每帧重排全部历史。
function pruneTracked(lines, blocks, width, height, maxCount) {
  const src = [];
  for (const l of lines || []) if (l) src.push(l);
  const keep = [];
  for (const l of src) if (mostlyOn(l, width, height)) keep.push(l);
  const cap = maxCount || 280;
  let capped = keep;
  if (keep.length > cap) {
    const cx = width / 2, cy = height / 2;
    capped = keep.slice().sort((a, b) => {
      const da = Math.abs(a.x + a.w / 2 - cx) + Math.abs(a.y + a.h / 2 - cy);
      const db = Math.abs(b.x + b.w / 2 - cx) + Math.abs(b.y + b.h / 2 - cy);
      return da - db;
    }).slice(0, cap);
  }
  const ids = new Set(capped.map(l => l.id));
  const nextBlocks = [];
  for (const b of blocks || []) {
    if (b && (b.ids || []).some(id => ids.has(id))) nextBlocks.push(b);
  }
  const blockN = (blocks || []).filter(Boolean).length;
  return {
    lines: capped,
    blocks: nextBlocks,
    dropped: capped.length !== src.length || nextBlocks.length !== blockN,
  };
}

// 识别范围要盖住跨过边界的行。贴着屏幕上沿或下沿的行，扩出去会被夹回 0 / 屏高，
// 数值其实没变。不能因此再标成“还要扩”，否则主进程死循环，整个软件卡死。
function coverLines(y0, y1, lines, height) {
  const list = lines || [];
  let guard = list.length + 2;
  while (guard-- > 0) {
    let top = y0, bot = y1;
    for (const l of list) {
      if (!l || !(l.h > 0) || !(l.y < bot && l.y + l.h > top)) continue;
      const ny0 = l.y - 4, ny1 = l.y + l.h + 4;
      if (ny0 < top) top = Math.max(0, ny0);
      if (ny1 > bot) bot = Math.min(height, ny1);
    }
    if (top === y0 && bot === y1) break;
    y0 = top;
    y1 = bot;
  }
  return { y0, y1 };
}

// 离屏幕太远的缓存丢掉。译文本身还在翻译器的磁盘缓存里，滚回来认出原文就不会再请求。
function trimCache(cache, width, height, max) {
  const cap = max || 700;
  if (!cache || cache.items.length <= cap) return 0;
  const scored = cache.items.map(it => {
    if (intersects(it, width, height)) return { it, d: -1 };
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    const dx = cx < 0 ? -cx : (cx > width ? cx - width : 0);
    const dy = cy < 0 ? -cy : (cy > height ? cy - height : 0);
    return { it, d: dx + dy };
  });
  scored.sort((a, b) => a.d - b.d);
  const removed = scored.length - cap;
  cache.items = scored.slice(0, cap).map(s => s.it);
  return removed;
}

module.exports = {
  createCache,
  zhOf,
  needsTranslate,
  remember,
  applyLineScroll,
  shiftBlocks,
  blocksInView,
  pruneTracked,
  coverLines,
  trimCache,
  clear,
};
