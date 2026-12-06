// 对准反馈状态机：node tools/screen-translate/focus.test.js
const assert = require('assert');
const {
  MODE, REVEAL, createFocusTracker, resetFocusTracker, stepFocus,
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

async function run() {
  await test('无命中且 needsOcr → scanning，highlightToken +1；重复 tick 不再 +1', () => {
    const t = createFocusTracker();
    const a = stepFocus(t, { now: 1000, px: 10, py: 20, hit: null, blockKey: null, hasZh: false, zh: null, needsOcr: true });
    assert.strictEqual(a.view.mode, MODE.SCANNING);
    assert.strictEqual(a.restartHighlight, true);
    const tok = t.highlightToken;
    const b = stepFocus(t, { now: 1080, px: 12, py: 22, hit: null, blockKey: null, hasZh: false, zh: null, needsOcr: true });
    assert.strictEqual(b.restartHighlight, false);
    assert.strictEqual(t.highlightToken, tok);
    assert.strictEqual(b.view.mode, MODE.SCANNING);
  });

  await test('无命中且不需要 OCR → none', () => {
    const t = createFocusTracker();
    stepFocus(t, { now: 1, px: 0, py: 0, hit: null, blockKey: null, hasZh: false, zh: null, needsOcr: true });
    const r = stepFocus(t, { now: 2, px: 0, py: 0, hit: null, blockKey: null, hasZh: false, zh: null, needsOcr: false });
    assert.strictEqual(r.view.mode, MODE.NONE);
  });

  await test('命中未译块 → source + enqueueTranslate；同一块重复 tick 不重开动画', () => {
    const t = createFocusTracker({ sourceHoldMs: 280, fadeMs: 280 });
    const hit = block();
    const a = stepFocus(t, { now: 1000, px: 150, py: 210, hit, blockKey: 'k1', hasZh: false, zh: null, needsOcr: false });
    assert.strictEqual(a.view.mode, MODE.BLOCK);
    assert.strictEqual(a.view.reveal, REVEAL.SOURCE);
    assert.strictEqual(a.restartHighlight, true);
    assert.strictEqual(a.restartContent, true);
    assert.strictEqual(a.enqueueTranslate, true);
    const ht = t.highlightToken, ct = t.contentToken;
    const b = stepFocus(t, { now: 1080, px: 151, py: 211, hit, blockKey: 'k1', hasZh: false, zh: null, needsOcr: false });
    assert.strictEqual(b.restartHighlight, false);
    assert.strictEqual(b.restartContent, false);
    assert.strictEqual(t.highlightToken, ht);
    assert.strictEqual(t.contentToken, ct);
    assert.strictEqual(b.enqueueTranslate, true);
    assert.strictEqual(b.view.reveal, REVEAL.SOURCE);
  });

  await test('source 未满 hold 即使有译文也不切；满 hold 后 → fading，再满 fade → done 并记入 revealed', () => {
    const t = createFocusTracker({ sourceHoldMs: 280, fadeMs: 280 });
    const hit = block();
    stepFocus(t, { now: 1000, px: 150, py: 210, hit, blockKey: 'k1', hasZh: false, zh: null, needsOcr: false });
    const early = stepFocus(t, { now: 1100, px: 150, py: 210, hit, blockKey: 'k1', hasZh: true, zh: '你好世界', needsOcr: false });
    assert.strictEqual(early.view.reveal, REVEAL.SOURCE);
    assert.strictEqual(early.restartContent, false);
    const fade = stepFocus(t, { now: 1300, px: 150, py: 210, hit, blockKey: 'k1', hasZh: true, zh: '你好世界', needsOcr: false });
    assert.strictEqual(fade.view.reveal, REVEAL.FADING);
    assert.strictEqual(fade.restartContent, true);
    const ct = t.contentToken;
    const mid = stepFocus(t, { now: 1400, px: 150, py: 210, hit, blockKey: 'k1', hasZh: true, zh: '你好世界', needsOcr: false });
    assert.strictEqual(mid.view.reveal, REVEAL.FADING);
    assert.strictEqual(mid.restartContent, false);
    assert.strictEqual(t.contentToken, ct);
    const done = stepFocus(t, { now: 1600, px: 150, py: 210, hit, blockKey: 'k1', hasZh: true, zh: '你好世界', needsOcr: false });
    assert.strictEqual(done.view.reveal, REVEAL.DONE);
    assert.ok(t.revealed.has('k1'));
  });

  await test('已有缓存译文的新块：先 source，不因 hasZh 直接 done；enqueueTranslate 为 false', () => {
    const t = createFocusTracker({ sourceHoldMs: 200, fadeMs: 200 });
    const hit = block();
    const a = stepFocus(t, { now: 1000, px: 150, py: 210, hit, blockKey: 'cached', hasZh: true, zh: '缓存译文', needsOcr: false });
    assert.strictEqual(a.view.reveal, REVEAL.SOURCE);
    assert.strictEqual(a.enqueueTranslate, false);
    assert.strictEqual(a.view.zh, '缓存译文');
  });

  await test('已 revealed 的块再划过：只高亮（DONE），不 enqueue、不重开 content 动画', () => {
    const t = createFocusTracker({ sourceHoldMs: 50, fadeMs: 50 });
    const hit = block();
    stepFocus(t, { now: 0, px: 1, py: 1, hit, blockKey: 'k2', hasZh: true, zh: '译', needsOcr: false });
    stepFocus(t, { now: 60, px: 1, py: 1, hit, blockKey: 'k2', hasZh: true, zh: '译', needsOcr: false }); // fading
    stepFocus(t, { now: 120, px: 1, py: 1, hit, blockKey: 'k2', hasZh: true, zh: '译', needsOcr: false }); // done
    assert.ok(t.revealed.has('k2'));
    // 移开
    stepFocus(t, { now: 200, px: 0, py: 0, hit: null, blockKey: null, hasZh: false, zh: null, needsOcr: false });
    const ctBefore = t.contentToken;
    const back = stepFocus(t, { now: 300, px: 1, py: 1, hit, blockKey: 'k2', hasZh: true, zh: '译', needsOcr: false });
    assert.strictEqual(back.view.reveal, REVEAL.DONE);
    assert.strictEqual(back.restartHighlight, true); // 新对准要有描边
    assert.strictEqual(back.restartContent, false);
    assert.strictEqual(back.enqueueTranslate, false);
    assert.strictEqual(t.contentToken, ctBefore);
  });

  await test('换到另一块：highlight/content token 都增加，新块走 source', () => {
    const t = createFocusTracker();
    const a = block({ text: 'A' });
    const b = block({ text: 'B', y: 400 });
    stepFocus(t, { now: 0, px: 1, py: 1, hit: a, blockKey: 'A', hasZh: false, zh: null, needsOcr: false });
    const ht = t.highlightToken, ct = t.contentToken;
    const r = stepFocus(t, { now: 10, px: 1, py: 410, hit: b, blockKey: 'B', hasZh: false, zh: null, needsOcr: false });
    assert.ok(t.highlightToken > ht);
    assert.ok(t.contentToken > ct);
    assert.strictEqual(r.view.blockKey, 'B');
    assert.strictEqual(r.view.reveal, REVEAL.SOURCE);
    assert.strictEqual(r.enqueueTranslate, true);
  });

  await test('resetFocusTracker 清掉 revealed 与模式', () => {
    const t = createFocusTracker();
    t.revealed.add('x');
    t.mode = MODE.BLOCK;
    resetFocusTracker(t);
    assert.strictEqual(t.mode, MODE.NONE);
    assert.strictEqual(t.revealed.size, 0);
  });

  console.log('passed ' + passed);
  process.exit(0);
}

run().catch(e => { console.error(e); process.exit(1); });
