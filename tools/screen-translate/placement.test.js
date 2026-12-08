// 已译段落缓存：node tools/screen-translate/placement.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { groupLines } = require('./layout');
const {
  createCache, zhOf, needsTranslate, remember, applyLineScroll, shiftBlocks, blocksInView,
  pruneTracked, trimCache, coverLines, clear,
} = require('./placement');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

function line(id, s, x, y) {
  return {
    id, s, x, y, w: 160, h: 18,
    bg: '222222', fg: 'eeeeee',
    ws: [{ s, x, w: 160 }],
  };
}

test('记下原文、译文、位置和稳定身份', () => {
  const cache = createCache();
  const block = groupLines([line(3, 'Hello cached', 20, 80)])[0];
  const id = remember(cache, block, '已缓存');
  assert.strictEqual(id, 's1');
  assert.strictEqual(block.placeId, 's1');
  assert.strictEqual(cache.items.length, 1);
  assert.strictEqual(cache.items[0].text, 'Hello cached');
  assert.strictEqual(cache.items[0].zh, '已缓存');
  assert.strictEqual(cache.items[0].x, 20);
  assert.strictEqual(cache.items[0].y, 80);
  assert.ok(cache.items[0].ids === undefined);
  assert.deepStrictEqual(cache.items[0].lineIds, [3]);
});

test('原文矩形往下移时，缓存和行一起动，身份不变', () => {
  const cache = createCache();
  const lines = [line(3, 'Hello cached', 20, 80)];
  const block = groupLines(lines)[0];
  const id = remember(cache, block, '已缓存');
  lines[0].placeId = id;
  assert.strictEqual(applyLineScroll(lines, cache, 0, 90, [3]), true);
  const moved = groupLines(lines)[0];
  assert.strictEqual(moved.y, 170);
  assert.strictEqual(lines[0].ws[0].x, 20);
  remember(cache, { ...moved, placeId: id, ids: [3], follows: true }, '已缓存');
  assert.strictEqual(cache.items[0].id, id);
  assert.strictEqual(cache.items[0].y, 170);
  assert.strictEqual(cache.items[0].zh, '已缓存');
  assert.strictEqual(cache.items.length, 1);
});

test('滚回旧位置直接用缓存，不发起新的翻译', () => {
  const cache = createCache();
  const lines = [line(3, 'Hello cached', 20, 80)];
  const id = remember(cache, groupLines(lines)[0], '已缓存');
  lines[0].placeId = id;
  applyLineScroll(lines, cache, 0, 90, [3]);
  applyLineScroll(lines, cache, 0, -90, [3]);
  const back = groupLines(lines)[0];
  assert.strictEqual(back.y, 80);
  let calls = 0;
  const peek = () => { calls++; return undefined; };
  assert.strictEqual(needsTranslate(cache, back.text, peek), false);
  assert.strictEqual(calls, 0);
  remember(cache, { ...back, placeId: id, ids: [3], follows: true }, zhOf(cache, back.text));
  assert.strictEqual(cache.items[0].id, id);
  assert.strictEqual(cache.items[0].y, 80);
  assert.strictEqual(cache.items[0].zh, '已缓存');
  assert.strictEqual(cache.items.length, 1);
});

test('没跟着滚的固定文字留在原地', () => {
  const cache = createCache();
  const moving = line(3, 'Hello cached', 20, 100);
  const fixed = line(4, 'Toolbar File Edit', 20, 4);
  remember(cache, groupLines([moving])[0], '已缓存');
  assert.strictEqual(applyLineScroll([moving, fixed], cache, 0, 40, [3]), true);
  assert.strictEqual(moving.y, 140);
  assert.strictEqual(fixed.y, 4);
  assert.strictEqual(fixed.follows, undefined);
});

test('滚出屏幕的缓存不跟着位移，译文仍可复用', () => {
  const cache = createCache();
  remember(cache, {
    text: 'Off screen sentence', x: 10, y: -40, w: 180, h: 18,
    lh: 16, pitch: 20, mid0: -30, n: 1, ids: [9], follows: true,
  }, '屏外');
  const lines = [line(3, 'Hello cached', 10, 100)];
  remember(cache, groupLines(lines)[0], '已缓存');
  applyLineScroll(lines, cache, 0, 80, [3]);
  const off = cache.items.find(it => it.text === 'Off screen sentence');
  assert.strictEqual(off.y, -40);
  assert.strictEqual(off.mid0, -30);
  assert.strictEqual(off.id, 's1');
  assert.strictEqual(zhOf(cache, 'Off screen sentence'), '屏外');
  assert.strictEqual(needsTranslate(cache, 'Off screen sentence', () => undefined), false);
  assert.strictEqual(blocksInView(cache, 800, 600).some(b => b.placeId === 's1'), false);
});

test('关掉工具才清空；内部重启不清', () => {
  const cache = createCache();
  remember(cache, groupLines([line(3, 'Hello cached', 20, 80)])[0], '已缓存');
  const kept = cache.items.length;
  assert.strictEqual(kept, 1);
  assert.strictEqual(zhOf(cache, 'Hello cached'), '已缓存');
  clear(cache);
  assert.strictEqual(cache.items.length, 0);
  assert.strictEqual(zhOf(cache, 'Hello cached'), undefined);
  assert.strictEqual(needsTranslate(cache, 'Hello cached', () => undefined), true);
});

test('工具只在 stop 清空缓存，resetState 不清', () => {
  const src = fs.readFileSync(path.join(__dirname, 'tool.js'), 'utf8');
  const reset = src.slice(src.indexOf('function resetState'), src.indexOf('function onDisplayChange'));
  const stop = src.slice(src.indexOf('function stop()'), src.indexOf('function teardown'));
  assert.ok(!reset.includes('clearPlacement'), '内部重启不能清缓存');
  assert.ok(stop.includes('clearPlacement(placement)'), '关掉工具要清缓存');
  assert.ok(!src.includes('priority: true') && !src.includes('priority:true'), '悬停不插队翻译');
  assert.ok(!src.includes('mergeVisible'), '有识别结果时不把离屏缓存画回屏幕');
});

test('这一帧没被点名的跟滚行留在原地', () => {
  const cache = createCache();
  const a = line(3, 'Hello cached', 20, 100);
  const b = line(4, 'Other sentence here', 20, 140);
  a.follows = true;
  b.follows = true;
  remember(cache, groupLines([a])[0], '已缓存');
  remember(cache, groupLines([b])[0], '另一句');
  assert.strictEqual(applyLineScroll([a, b], cache, 0, 30, [3]), true);
  assert.strictEqual(a.y, 130);
  assert.strictEqual(b.y, 140);
  assert.strictEqual(b.follows, true);
});

test('滚动只挪被点名的段落', () => {
  const a = groupLines([line(3, 'Hello cached', 20, 80)])[0];
  const b = groupLines([line(4, 'Toolbar File Edit', 20, 4)])[0];
  const mid = a.mid0;
  assert.strictEqual(shiftBlocks([a, b], 0, 25, [3]), true);
  assert.strictEqual(a.y, 105);
  assert.strictEqual(a.mid0, mid + 25);
  assert.strictEqual(a.follows, true);
  assert.strictEqual(b.y, 4);
  assert.strictEqual(b.follows, undefined);
});

test('离开屏幕的行剪掉后不再画回，同一句英文不需要新的翻译', () => {
  const cache = createCache();
  const on = line(3, 'Hello cached', 20, 100);
  const off = line(4, 'Other sentence here', 20, -80);
  const blocks = [groupLines([on])[0], groupLines([off])[0]];
  remember(cache, blocks[0], '已缓存');
  remember(cache, blocks[1], '另一句');
  const next = pruneTracked([on, off], blocks, 800, 600, 280);
  assert.strictEqual(next.lines.length, 1);
  assert.strictEqual(next.lines[0].id, 3);
  assert.strictEqual(next.blocks.length, 1);
  assert.strictEqual(next.blocks.some(b => b.text === 'Other sentence here'), false);
  assert.strictEqual(next.dropped, true);
  applyLineScroll(next.lines, cache, 0, 100, [3]);
  const back = cache.items.find(it => it.text === 'Other sentence here');
  assert.strictEqual(back.y, -80);
  assert.strictEqual(zhOf(cache, 'Other sentence here'), '另一句');
  assert.strictEqual(needsTranslate(cache, 'Other sentence here', () => undefined), false);
});

test('当前段落滚动时，缓存里的另一句留在原处', () => {
  const cache = createCache();
  const live = groupLines([line(3, 'Hello cached', 20, 100)])[0];
  remember(cache, live, '已缓存');
  remember(cache, {
    text: 'Off screen sentence', x: 20, y: 220, w: 180, h: 18,
    lh: 16, pitch: 20, mid0: 229, n: 1, ids: [9], follows: true,
  }, '屏外');
  const ghost = cache.items.find(it => it.text === 'Off screen sentence');
  applyLineScroll([line(3, 'Hello cached', 20, 100)], cache, 0, 40, [3]);
  assert.strictEqual(ghost.y, 220);
  assert.strictEqual(ghost.mid0, 229);
  assert.strictEqual(needsTranslate(cache, live.text, () => undefined), false);
  assert.strictEqual(needsTranslate(cache, 'Off screen sentence', () => undefined), false);
  assert.notStrictEqual(live.placeId, ghost.id);
});

test('缓存太多时先丢掉离屏幕最远的', () => {
  const cache = createCache();
  for (let i = 0; i < 5; i++) {
    remember(cache, {
      text: 'Line ' + i + ' text', x: 10, y: i === 0 ? 40 : -1000 * i, w: 100, h: 18,
      lh: 16, pitch: 20, mid0: 0, n: 1, ids: [i + 1],
    }, '译' + i);
  }
  const removed = trimCache(cache, 800, 600, 2);
  assert.strictEqual(removed, 3);
  assert.strictEqual(cache.items.length, 2);
  assert.ok(cache.items.some(it => it.y === 40));
});

test('贴着屏幕边缘的行不会让识别范围死循环', () => {
  const top = coverLines(0, 128, [{ y: -10, h: 30 }], 1080);
  assert.deepStrictEqual(top, { y0: 0, y1: 128 });
  const bot = coverLines(900, 1080, [{ y: 1070, h: 40 }], 1080);
  assert.deepStrictEqual(bot, { y0: 900, y1: 1080 });
  const grown = coverLines(80, 100, [{ y: 70, h: 20 }, { y: 60, h: 15 }, { y: 90, h: 20 }], 1080);
  assert.deepStrictEqual(grown, { y0: 56, y1: 114 });
});

console.log(passed + ' passed');
