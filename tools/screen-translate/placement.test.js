// 已译段落缓存：node tools/screen-translate/placement.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { groupLines } = require('./layout');
const {
  createCache, zhOf, needsTranslate, remember, applyLineScroll, blocksInView, clear,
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

test('滚出屏幕的缓存跟着下一次滚动回来', () => {
  const cache = createCache();
  remember(cache, {
    text: 'Off screen sentence', x: 10, y: -40, w: 180, h: 18,
    lh: 16, pitch: 20, mid0: -30, n: 1, ids: [9], follows: true,
  }, '屏外');
  const lines = [line(3, 'Hello cached', 10, 100)];
  remember(cache, groupLines(lines)[0], '已缓存');
  applyLineScroll(lines, cache, 0, 80, [3]);
  const off = cache.items.find(it => it.text === 'Off screen sentence');
  assert.strictEqual(off.y, 40);
  assert.strictEqual(off.id, 's1');
  assert.strictEqual(blocksInView(cache, 800, 600).some(b => b.placeId === 's1' && b.y === 40), true);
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
});

console.log(passed + ' passed');
