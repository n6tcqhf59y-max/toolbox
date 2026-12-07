const assert = require('assert');
const { isOneLine, whiteSpaceFor, stackZIndex, fontSizeFor, shouldRestartPop } = require('./overlay-layout');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

test('单行 nowrap，多行 normal', () => {
  assert.strictEqual(whiteSpaceFor(1), 'nowrap');
  assert.strictEqual(whiteSpaceFor(3), 'normal');
  assert.ok(isOneLine(1));
  assert.ok(!isOneLine(2));
});

test('越靠后 z-index 越高', () => {
  assert.strictEqual(stackZIndex(0), 1);
  assert.strictEqual(stackZIndex(5), 6);
  assert.ok(stackZIndex(2) > stackZIndex(1));
});

test('字号仍贴近 em、无 10px 地板', () => {
  assert.ok(fontSizeFor(8) < 10);
});

test('弹出动画只在 highlightToken 变化时重开', () => {
  assert.ok(shouldRestartPop(-1, 0));
  assert.ok(!shouldRestartPop(3, 3));
  assert.ok(shouldRestartPop(3, 4));
});

console.log('passed ' + passed);
process.exit(0);
