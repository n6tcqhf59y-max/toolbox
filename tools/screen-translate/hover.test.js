// 悬停命中自测：node tools/screen-translate/hover.test.js
// 不创建窗口，不盖屏幕。
const assert = require('assert');
const { HINT, hitBlock, hoverFeedback, blocksForOverlay } = require('./hover');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

const pending = { k: 'p', x: 100, y: 80, w: 80, h: 20, pending: true };
const ready = { k: 'r', x: 400, y: 300, w: 120, h: 24, pending: false };

test('空白处没有任何提示，旁边有未译完的段也不算', () => {
  for (const [x, y] of [[0, 0], [10, 10], [99, 90], [181, 90], [100, 79], [190, 200], [300, 310]]) {
    const fb = hoverFeedback([pending, ready], x, y);
    assert.strictEqual(fb.hint, '', `(${x},${y}) hint`);
    assert.strictEqual(fb.glow, null, `(${x},${y}) glow`);
  }
  assert.strictEqual(hoverFeedback([], 100, 90).hint, '');
  assert.strictEqual(hoverFeedback(null, 100, 90).hint, '');
});

test('指针在未译完的文字上才显示正在翻译，并给出这块的边框', () => {
  const fb = hoverFeedback([pending, ready], 100, 80);
  assert.strictEqual(fb.hint, HINT);
  assert.strictEqual(HINT, '正在翻译');
  assert.deepStrictEqual(fb.glow, { k: 'p', x: 100, y: 80, w: 80, h: 20 });
  const edge = hoverFeedback([pending], 180, 100);
  assert.strictEqual(edge.hint, '正在翻译');
  assert.strictEqual(hoverFeedback([pending], 181, 100).hint, '');
  assert.strictEqual(hoverFeedback([pending], 100, 101).hint, '');
});

test('已经译好的文字只走光，不显示正在翻译', () => {
  const fb = hoverFeedback([pending, ready], 410, 310);
  assert.strictEqual(fb.hint, '');
  assert.deepStrictEqual(fb.glow, { k: 'r', x: 400, y: 300, w: 120, h: 24 });
});

test('重叠时命中更小的文字框，不会把外层大框当成空白处的提示', () => {
  const big = { k: 'big', x: 0, y: 0, w: 500, h: 400, pending: true };
  const small = { k: 'small', x: 40, y: 50, w: 30, h: 12, pending: false };
  const onSmall = hoverFeedback([big, small], 50, 56);
  assert.strictEqual(onSmall.hint, '');
  assert.strictEqual(onSmall.glow.k, 'small');
  const onBig = hoverFeedback([big, small], 10, 10);
  assert.strictEqual(onBig.hint, '正在翻译');
  assert.strictEqual(onBig.glow.k, 'big');
});

test('一样大时取后画的那块', () => {
  const a = { k: 'a', x: 0, y: 0, w: 20, h: 10, pending: true };
  const b = { k: 'b', x: 0, y: 0, w: 20, h: 10, pending: false };
  assert.strictEqual(hitBlock([a, b], 5, 5).k, 'b');
  assert.strictEqual(hoverFeedback([a, b], 5, 5).hint, '');
});

test('非法坐标和空框不当成命中', () => {
  assert.strictEqual(hitBlock([pending], NaN, 90), null);
  assert.strictEqual(hitBlock([{ k: 'z', x: 0, y: 0, w: 0, h: 10, pending: true }], 0, 0), null);
  assert.strictEqual(hoverFeedback([pending], Infinity, 0).hint, '');
});

test('浮层列表：未译完和失败只进命中，译好的才盖字', () => {
  const src = [
    { text: 'Hello world', x: 0, y: 0, w: 100, h: 20, lh: 16, pitch: 18, mid0: 10, n: 1, bg: 'ffffff', fg: '111111' },
    { text: 'Already done', x: 0, y: 40, w: 80, h: 20, lh: 16, pitch: 18, mid0: 50, n: 1, bg: 'ffffff', fg: '111111' },
    { text: 'Same text', x: 10, y: 80, w: 40, h: 16, lh: 14, pitch: 16, mid0: 88, n: 1, bg: '000000', fg: 'ffffff' },
    { text: 'Fresh line', x: 0, y: 120, w: 60, h: 18, lh: 16, pitch: 18, mid0: 128, n: 1, bg: 'eeeeee', fg: '222222' },
  ];
  const stale = new Set(['Already done|0|40']);
  const peek = t => {
    if (t === 'Hello world') return undefined;
    if (t === 'Already done') return '已经完成';
    if (t === 'Same text') return 'Same text';
    return '新的一行';
  };
  const pack = blocksForOverlay(src, {
    peek,
    isStale: b => stale.has(`${b.text}|${b.x}|${b.y}`),
    keyOf: b => `${b.text}|${b.x}|${b.y}`,
    sf: 2,
  });
  assert.deepStrictEqual(pack.hits.map(h => h.k), ['Hello world|0|0', 'Already done|0|40', 'Same text|10|80', 'Fresh line|0|120']);
  assert.strictEqual(pack.hits[0].pending, true);
  assert.strictEqual(pack.hits[0].hint, '正在翻译');
  assert.strictEqual(pack.hits[0].w, 50);
  assert.strictEqual(pack.hits[0].zh, undefined);
  assert.strictEqual(pack.hits[1].pending, true);
  assert.strictEqual(pack.hits[1].y, 20);
  assert.strictEqual(pack.hits[2].failed, true);
  assert.strictEqual(pack.hits[2].hint, '翻译失败：无法翻译该标识符');
  assert.ok(!pack.blocks.some(b => b.k === 'Same text|10|80'));
  assert.deepStrictEqual(pack.blocks.map(b => b.k), ['Fresh line|0|120']);
  assert.strictEqual(pack.blocks[0].pending, false);
  assert.strictEqual(pack.blocks[0].zh, '新的一行');
  assert.strictEqual(pack.blocks[0].x, 0);
  assert.strictEqual(pack.blocks[0].y, 60);
  assert.strictEqual(pack.blocks[0].w, 30);
  assert.strictEqual(pack.blocks[0].mid0, 64);
  // 空白处对着「还在翻」的列表：点在两段之间仍然没有提示
  const gap = hoverFeedback(pack.hits, 10, 15);
  assert.strictEqual(gap.hint, '');
  assert.strictEqual(gap.glow, null);
  const onPending = hoverFeedback(pack.hits, 10, 5);
  assert.strictEqual(onPending.hint, '正在翻译');
  const onReady = hoverFeedback(pack.hits, 5, 64);
  assert.strictEqual(onReady.hint, '');
  assert.strictEqual(onReady.glow.k, 'Fresh line|0|120');
  const onFail = hoverFeedback(pack.hits, 10, 44);
  assert.strictEqual(onFail.hint, '翻译失败：无法翻译该标识符');
  const besideFail = hoverFeedback(pack.hits, 0, 44);
  assert.strictEqual(besideFail.hint, '');
  assert.strictEqual(besideFail.glow, null);
});

test('接口报错的段显示翻译失败，旁边空白没有提示', () => {
  const src = [
    { text: 'Timeout', x: 0, y: 0, w: 80, h: 20, lh: 16, pitch: 18, mid0: 10, n: 1, bg: 'ffffff', fg: '111111' },
  ];
  const pack = blocksForOverlay(src, {
    peek: () => undefined,
    keyOf: b => b.text,
    sf: 1,
    errorOf: () => '接口超时',
  });
  assert.strictEqual(pack.blocks.length, 0);
  assert.strictEqual(pack.hits[0].failed, true);
  assert.strictEqual(pack.hits[0].pending, false);
  assert.strictEqual(hoverFeedback(pack.hits, 10, 10).hint, '翻译失败：接口超时');
  assert.strictEqual(hoverFeedback(pack.hits, 90, 10).hint, '');
  assert.strictEqual(hoverFeedback(pack.hits, 90, 10).glow, null);
});

console.log(passed + ' passed');
