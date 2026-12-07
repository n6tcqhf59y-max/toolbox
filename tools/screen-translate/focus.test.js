const assert = require('assert');
const {
  MODE, TIP, DISPLAY, createFocusTracker, resetFocusTracker, stepFocus, tipLabel,
} = require('./focus');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok  ' + name);
}

function block(over = {}) {
  return {
    text: 'Hello world',
    x: 100, y: 200, w: 300, h: 40,
    lh: 20, pitch: 24, mid0: 210, n: 1,
    bg: 'ffffff', fg: '111111',
    ...over,
  };
}

function snap(over = {}) {
  return {
    now: 1000, px: 150, py: 210,
    hit: null, blockKey: null,
    hasZh: false, zh: null,
    needsOcr: false, translateError: null,
    sameAsSource: false, untranslatable: false,
    ...over,
  };
}

test('无命中 + needsOcr → scanning；重复 tick 不重开', () => {
  const t = createFocusTracker();
  const a = stepFocus(t, snap({ needsOcr: true, px: 10, py: 20 }));
  assert.strictEqual(a.view.tip, TIP.OCR);
  assert.strictEqual(a.restartHighlight, true);
  const tok = t.highlightToken;
  const b = stepFocus(t, snap({ needsOcr: true, px: 12, py: 22, now: 1080 }));
  assert.strictEqual(b.restartHighlight, false);
  assert.strictEqual(t.highlightToken, tok);
});

test('已译悬停：立刻 SOURCE、无提示', () => {
  const t = createFocusTracker();
  const hit = block();
  const a = stepFocus(t, snap({ hit, blockKey: 'k1', hasZh: true, zh: '你好世界' }));
  assert.strictEqual(a.view.display, DISPLAY.SOURCE);
  assert.strictEqual(a.view.tip, TIP.NONE);
  assert.strictEqual(a.enqueueTranslate, false);
});

test('未译：翻译中保持；重复 tick tip 仍在且不重开高亮', () => {
  const t = createFocusTracker();
  const hit = block();
  stepFocus(t, snap({ hit, blockKey: 'k2' }));
  const tok = t.highlightToken;
  const b = stepFocus(t, snap({ hit, blockKey: 'k2', now: 1100 }));
  assert.strictEqual(b.view.tip, TIP.TRANSLATING);
  assert.strictEqual(b.view.tipText, '翻译中');
  assert.strictEqual(t.highlightToken, tok);
});

test('OCR 中提示正在识别', () => {
  const t = createFocusTracker();
  const hit = block();
  const a = stepFocus(t, snap({ hit, blockKey: 'k3', needsOcr: true }));
  assert.strictEqual(a.view.tip, TIP.OCR);
  assert.strictEqual(a.enqueueTranslate, false);
});

test('翻译成功：立刻 display=none 露出中文；tip=成功；移开后 settled', () => {
  const t = createFocusTracker();
  const hit = block();
  stepFocus(t, snap({ hit, blockKey: 'k4' }));
  const ok = stepFocus(t, snap({ hit, blockKey: 'k4', hasZh: true, zh: '你好', now: 1200 }));
  assert.strictEqual(ok.view.tip, TIP.SUCCESS);
  assert.strictEqual(ok.view.display, DISPLAY.NONE); // 立刻出中文
  assert.ok(!t.settled.has('k4'));
  stepFocus(t, snap({ now: 1300, px: 0, py: 0 }));
  assert.ok(t.settled.has('k4'));
  const back = stepFocus(t, snap({ hit, blockKey: 'k4', hasZh: true, zh: '你好', now: 1400 }));
  assert.strictEqual(back.view.tip, TIP.NONE);
  assert.strictEqual(back.view.display, DISPLAY.SOURCE);
});

test('译文与原文相同 → 翻译失败，不 settled', () => {
  const t = createFocusTracker();
  const hit = block({ text: 'github' });
  const a = stepFocus(t, snap({
    hit, blockKey: 'gh', hasZh: true, zh: 'github', sameAsSource: true,
    translateError: '无法翻译该标识符',
  }));
  assert.strictEqual(a.view.tip, TIP.FAILED);
  assert.ok(a.view.tipText.includes('翻译失败'));
  stepFocus(t, snap({ now: 2, px: 0, py: 0 }));
  assert.ok(!t.settled.has('gh'));
});

test('shouldTranslate 跳过的标识符：untranslatable → 失败提示', () => {
  const t = createFocusTracker();
  const hit = block({ text: 'getUserName' });
  const a = stepFocus(t, snap({
    hit, blockKey: 'id1', untranslatable: true, translateError: '无法翻译该标识符',
  }));
  assert.strictEqual(a.view.tip, TIP.FAILED);
  assert.strictEqual(a.enqueueTranslate, false);
});

test('接口错误 → 翻译失败；移开不 settled', () => {
  const t = createFocusTracker();
  const hit = block();
  stepFocus(t, snap({ hit, blockKey: 'k5' }));
  const fail = stepFocus(t, snap({ hit, blockKey: 'k5', translateError: '接口返回异常 (429)', now: 1100 }));
  assert.strictEqual(fail.view.tip, TIP.FAILED);
  assert.ok(fail.view.tipText.includes('429'));
  stepFocus(t, snap({ now: 1200, px: 0, py: 0 }));
  assert.ok(!t.settled.has('k5'));
});

test('key 微抖（同文案近矩形）保持 tip，不重开高亮', () => {
  const t = createFocusTracker();
  const hit = block();
  stepFocus(t, snap({ hit, blockKey: 'Hello world|100|200' }));
  const tok = t.highlightToken;
  const hit2 = block({ x: 101, y: 201 }); // OCR 微抖
  const b = stepFocus(t, snap({ hit: hit2, blockKey: 'Hello world|101|201', now: 1100 }));
  assert.strictEqual(b.view.tip, TIP.TRANSLATING);
  assert.strictEqual(b.restartHighlight, false);
  assert.strictEqual(t.highlightToken, tok);
});

test('短时丢命中但光标仍在框附近：tip 不消失', () => {
  const t = createFocusTracker();
  const hit = block();
  stepFocus(t, snap({ hit, blockKey: 'kSticky' }));
  assert.strictEqual(t.tip, TIP.TRANSLATING);
  const keep = stepFocus(t, snap({ now: 1100, px: 150, py: 210, hit: null, blockKey: null, needsOcr: false }));
  assert.strictEqual(keep.view.mode, MODE.BLOCK);
  assert.strictEqual(keep.view.tip, TIP.TRANSLATING);
});

test('tipLabel 文案', () => {
  assert.strictEqual(tipLabel(TIP.OCR), '正在识别');
  assert.strictEqual(tipLabel(TIP.TRANSLATING), '翻译中');
  assert.strictEqual(tipLabel(TIP.SUCCESS), '翻译成功');
  assert.strictEqual(tipLabel(TIP.FAILED, '网络错误'), '翻译失败：网络错误');
});

test('reset 清空 settled', () => {
  const t = createFocusTracker();
  t.settled.add('x');
  resetFocusTracker(t);
  assert.strictEqual(t.settled.size, 0);
});

console.log('passed ' + passed);
process.exit(0);
