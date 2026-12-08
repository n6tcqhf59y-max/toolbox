// 屏幕翻译开着时记住已经译好的段落：原文、译文、位置、稳定身份。
// 画面滚动时这些段落跟着动，滚回来直接用缓存，不再发起翻译。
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

// 识别进程报了一次内容滚动。ids 是这次跟着动的行。
// 已经在跟滚的段落（包括滚出屏幕的）用同一个位移，不在这批里的固定文字不动。
function applyLineScroll(lines, cache, dx, dy, ids) {
  if (!cache || (!dx && !dy)) return false;
  const set = new Set(ids || []);
  let marked = false;
  for (const l of lines || []) {
    if (l && set.has(l.id)) { l.follows = true; marked = true; }
  }
  for (const it of cache.items) {
    if ((it.lineIds || []).some(id => set.has(id))) { it.follows = true; marked = true; }
  }
  if (!marked) return false;
  for (const l of lines || []) {
    if (!l || !l.follows) continue;
    l.x += dx;
    l.y += dy;
    if (Array.isArray(l.ws)) {
      for (const w of l.ws) if (w && typeof w.x === 'number') w.x += dx;
    }
  }
  const live = new Set();
  for (const l of lines || []) if (l && l.id != null) live.add(l.id);
  for (const it of cache.items) {
    if (!it.follows) continue;
    if ((it.lineIds || []).some(id => live.has(id))) continue;
    it.x += dx;
    it.y += dy;
    if (typeof it.mid0 === 'number') it.mid0 += dy;
  }
  return true;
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

module.exports = {
  createCache,
  zhOf,
  needsTranslate,
  remember,
  applyLineScroll,
  blocksInView,
  clear,
};
