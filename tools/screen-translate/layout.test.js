// 字号估算：node tools/screen-translate/layout.test.js
const assert = require('assert');
const { lineMetrics, displayFontSize, groupLines, shouldTranslate } = require('./layout');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

test('全小写无升部降部：OCR 框略松时 em 不得放大到数倍', () => {
  // 视觉约 8，OCR 框常给到 12~15
  const m = lineMetrics({ s: 'same more ease', x: 0, y: 0, w: 120, h: 15 });
  assert.ok(m.em <= 15 * 1.35 + 1e-9);
  assert.ok(m.em < 22, '不得再到 ~30');
  assert.ok(m.em / 8 < 2.5, '相对真实小字不得数倍放大');
});

test('小字 displayFontSize 不用 10px 地板', () => {
  assert.strictEqual(displayFontSize(8), 7.6);
  assert.ok(displayFontSize(8) < 10);
  assert.ok(displayFontSize(6) < 10);
});

test('有升部+降部的 sure 行：em ≈ 框高', () => {
  const m = lineMetrics({ s: 'Quick jumps', x: 0, y: 0, w: 100, h: 20 });
  assert.ok(m.sure);
  assert.ok(Math.abs(m.em - 20) < 1e-9);
});

test('只有升部时有 cap，避免框边一两像素被放大失控', () => {
  const m = lineMetrics({ s: 'Home', x: 0, y: 0, w: 40, h: 12 });
  assert.ok(!m.sure);
  assert.ok(m.em <= 12 * 1.35 + 1e-9);
});

test('groupLines 后小写块 lh 仍受 cap 约束', () => {
  const blocks = groupLines([
    { id: 1, s: 'same more ease please', x: 10, y: 20, w: 180, h: 14, bg: 'ffffff', fg: '111111' },
  ]);
  assert.ok(blocks.length >= 1);
  assert.ok(blocks[0].lh <= 14 * 1.35 + 1e-9);
  assert.ok(displayFontSize(blocks[0].lh) < 20);
});

console.log('passed ' + passed);
process.exit(0);
