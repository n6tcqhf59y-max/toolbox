// 对准反馈状态机：node tools/screen-translate/focus.test.js
const assert = require('assert');
const {
  MODE, TIP, DISPLAY, createFocusTracker, resetFocusTracker, stepFocus, tipLabel,
} = require('./focus');

let passed = 0;
function test(name, fn) {
  const r = fn();
  if (r && typeof r.then === 'function') {
    return r.then(() => { passed++; console.log('ok  ' + name); });
  }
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
    ...over,
  };
}

async function run() {
  await test('无命中 + needsOcr → scanning / 正在识别；重复 tick 不重开跑马灯', () => {
    const t = createFocusTracker();
    const a = stepFocus(t, snap({ needsOcr: true, px: 10, py: 20 }));
    assert.strictEqual(a.view.mode, MODE.SCANNING);
    assert.strictEqual(a.view.tip, TIP.OCR);
    assert.strictEqual(a.view.tipText, '正在识别');
    assert.strictEqual(a.restartHighlight, true);
    const tok = t.highlightToken;
    const b = stepFocus(t, snap({ needsOcr: true, px: 12, py: 22, now: 1080 }));
    assert.strictEqual(b.restartHighlight, false);
    assert.strictEqual(t.highlightToken, tok);
  });

  await test('已译（有缓存）悬停：立刻 SOURCE、无提示、不 enqueue', () => {
    const t = createFocusTracker();
    const hit = block();
    const a = stepFocus(t, snap({ hit, blockKey: 'k1', hasZh: true, zh: '你好世界' }));
    assert.strictEqual(a.view.mode, MODE.BLOCK);
    assert.strictEqual(a.view.display, DISPLAY.SOURCE);
    assert.strictEqual(a.view.tip, TIP.NONE);
    assert.strictEqual(a.view.tipText, '');
    assert.strictEqual(a.enqueueTranslate, false);
    assert.ok(t.settled.has('k1'));
    const tok = t.highlightToken;
    const b = stepFocus(t, snap({ hit, blockKey: 'k1', hasZh: true, zh: '你好世界', now: 1100 }));
    assert.strictEqual(b.restartHighlight, false);
    assert.strictEqual(t.highlightToken, tok);
    assert.strictEqual(b.view.display, DISPLAY.SOURCE);
    assert.strictEqual(b.view.tip, TIP.NONE);
  });

  await test('未译块：先翻译中并 enqueue；同一块重复 tick 不重开跑马灯', () => {
    const t = createFocusTracker();
    const hit = block();
    const a = stepFocus(t, snap({ hit, blockKey: 'k2' }));
    assert.strictEqual(a.view.tip, TIP.TRANSLATING);
    assert.strictEqual(a.view.tipText, '翻译中');
    assert.strictEqual(a.enqueueTranslate, true);
    assert.strictEqual(a.restartHighlight, true);
    const tok = t.highlightToken;
    const b = stepFocus(t, snap({ hit, blockKey: 'k2', now: 1080 }));
    assert.strictEqual(b.restartHighlight, false);
    assert.strictEqual(t.highlightToken, tok);
    assert.strictEqual(b.view.tip, TIP.TRANSLATING);
    assert.strictEqual(b.enqueueTranslate, true);
  });

  await test('未译块 OCR 中：提示正在识别，不 enqueue', () => {
    const t = createFocusTracker();
    const hit = block();
    const a = stepFocus(t, snap({ hit, blockKey: 'k3', needsOcr: true }));
    assert.strictEqual(a.view.tip, TIP.OCR);
    assert.strictEqual(a.enqueueTranslate, false);
  });

  await test('翻译成功：悬停显示翻译成功；移开后 settled；再进入只切原文无提示', () => {
    const t = createFocusTracker();
    const hit = block();
    stepFocus(t, snap({ hit, blockKey: 'k4' }));
    const ok = stepFocus(t, snap({ hit, blockKey: 'k4', hasZh: true, zh: '你好', now: 1200 }));
    assert.strictEqual(ok.view.tip, TIP.SUCCESS);
    assert.strictEqual(ok.view.tipText, '翻译成功');
    assert.strictEqual(ok.view.display, DISPLAY.SOURCE); // 仍悬停：藏中文、看原文
    assert.ok(!t.settled.has('k4')); // 还没移开
    // 移开
    stepFocus(t, snap({ now: 1300, px: 0, py: 0 }));
    assert.ok(t.settled.has('k4'));
    // 再进入
    const back = stepFocus(t, snap({ hit, blockKey: 'k4', hasZh: true, zh: '你好', now: 1400 }));
    assert.strictEqual(back.view.tip, TIP.NONE);
    assert.strictEqual(back.view.display, DISPLAY.SOURCE);
    assert.strictEqual(back.enqueueTranslate, false);
  });

  await test('翻译失败：提示带真实错误；移开不 settled；再进入仍走未译管线', () => {
    const t = createFocusTracker();
    const hit = block();
    stepFocus(t, snap({ hit, blockKey: 'k5' }));
    const fail = stepFocus(t, snap({
      hit, blockKey: 'k5', now: 1100,
      translateError: '接口返回异常 (429)',
    }));
    assert.strictEqual(fail.view.tip, TIP.FAILED);
    assert.ok(fail.view.tipText.includes('翻译失败'));
    assert.ok(fail.view.tipText.includes('429'));
    stepFocus(t, snap({ now: 1200, px: 0, py: 0 }));
    assert.ok(!t.settled.has('k5'));
    const back = stepFocus(t, snap({ hit, blockKey: 'k5', now: 1300 }));
    assert.strictEqual(back.view.tip, TIP.TRANSLATING);
    assert.strictEqual(back.enqueueTranslate, true);
  });

  await test('换块：highlightToken 增加；旧块若成功则 settled', () => {
    const t = createFocusTracker();
    const a = block({ text: 'A' });
    const b = block({ text: 'B', y: 400 });
    stepFocus(t, snap({ hit: a, blockKey: 'A' }));
    stepFocus(t, snap({ hit: a, blockKey: 'A', hasZh: true, zh: '甲', now: 1100 }));
    const tok = t.highlightToken;
    const r = stepFocus(t, snap({ hit: b, blockKey: 'B', px: 150, py: 410, now: 1200 }));
    assert.ok(t.settled.has('A'));
    assert.ok(t.highlightToken > tok);
    assert.strictEqual(r.view.blockKey, 'B');
    assert.strictEqual(r.view.tip, TIP.TRANSLATING);
  });

  await test('首次翻译成功仍悬停：display=source 藏中文；移开 leaveCurrent 后 settled，再进入无提示', () => {
    const t = createFocusTracker();
    const hit = block();
    stepFocus(t, snap({ hit, blockKey: 'hold' }));
    const ok = stepFocus(t, snap({ hit, blockKey: 'hold', hasZh: true, zh: '完成', now: 1100 }));
    assert.strictEqual(ok.view.tip, TIP.SUCCESS);
    assert.strictEqual(ok.view.display, DISPLAY.SOURCE);
    assert.strictEqual(ok.view.text, 'Hello world');
    assert.ok(!t.settled.has('hold'));
    // 同一悬停重复 tick 保持该态，不取消 SOURCE、不重开高亮
    const tok = t.highlightToken;
    const stay = stepFocus(t, snap({ hit, blockKey: 'hold', hasZh: true, zh: '完成', now: 1180 }));
    assert.strictEqual(stay.view.tip, TIP.SUCCESS);
    assert.strictEqual(stay.view.display, DISPLAY.SOURCE);
    assert.strictEqual(stay.restartHighlight, false);
    assert.strictEqual(t.highlightToken, tok);
    // 移开：记下 settled，display 清空，之后才该露出中文
    const left = stepFocus(t, snap({ now: 1300, px: 0, py: 0 }));
    assert.ok(t.settled.has('hold'));
    assert.strictEqual(left.view.mode, MODE.NONE);
    assert.strictEqual(left.view.display, DISPLAY.NONE);
    assert.strictEqual(left.view.tip, TIP.NONE);
    const back = stepFocus(t, snap({ hit, blockKey: 'hold', hasZh: true, zh: '完成', now: 1400 }));
    assert.strictEqual(back.view.tip, TIP.NONE);
    assert.strictEqual(back.view.display, DISPLAY.SOURCE);
  });

  await test('tipLabel 覆盖四种文案', () => {
    assert.strictEqual(tipLabel(TIP.OCR), '正在识别');
    assert.strictEqual(tipLabel(TIP.TRANSLATING), '翻译中');
    assert.strictEqual(tipLabel(TIP.SUCCESS), '翻译成功');
    assert.strictEqual(tipLabel(TIP.FAILED, '网络错误'), '翻译失败：网络错误');
    assert.strictEqual(tipLabel(TIP.NONE), '');
  });

  await test('resetFocusTracker 清空 settled', () => {
    const t = createFocusTracker();
    t.settled.add('x');
    t.mode = MODE.BLOCK;
    resetFocusTracker(t);
    assert.strictEqual(t.mode, MODE.NONE);
    assert.strictEqual(t.settled.size, 0);
  });

  console.log('passed ' + passed);
  process.exit(0);
}

run().catch(e => { console.error(e); process.exit(1); });
