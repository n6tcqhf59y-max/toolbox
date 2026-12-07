// 弹出动画交互：node tools/screen-translate/focus-pop.test.js
const assert = require('assert');
const { clearPop, runPop, applyFocusPop, createFocusPopState } = require('./focus-pop');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

function mockEl(init) {
  const set = new Set(init || []);
  let addPopRun = 0, removePopRun = 0, addPop = 0;
  return {
    offsetWidth: 0,
    classList: {
      add: (...xs) => {
        for (const c of xs) {
          if (c === 'pop-run') addPopRun++;
          if (c === 'pop') addPop++;
          set.add(c);
        }
      },
      remove: (...xs) => {
        for (const c of xs) {
          if (c === 'pop-run' && set.has('pop-run')) removePopRun++;
          set.delete(c);
        }
      },
      contains: c => set.has(c),
    },
    has: c => set.has(c),
    stats: () => ({ addPopRun, removePopRun, addPop, classes: [...set] }),
  };
}

test('clearPop 去掉所有元素的 pop / pop-run', () => {
  const a = mockEl(['pop', 'pop-run']);
  const b = mockEl(['pop', 'pop-run']);
  clearPop([a, b]);
  assert.ok(!a.has('pop') && !a.has('pop-run'));
  assert.ok(!b.has('pop') && !b.has('pop-run'));
});

test('runPop(restart=true) 会摘掉再挂上 pop-run', () => {
  const el = mockEl(['pop', 'pop-run']);
  runPop(el, true);
  const s = el.stats();
  assert.ok(s.removePopRun >= 1);
  assert.ok(s.addPopRun >= 1);
  assert.ok(el.has('pop') && el.has('pop-run'));
});

test('runPop(restart=false) 已有 pop-run 时不再 add', () => {
  const el = mockEl(['pop', 'pop-run']);
  runPop(el, false);
  const s = el.stats();
  assert.strictEqual(s.addPopRun, 0);
  assert.strictEqual(s.removePopRun, 0);
  assert.ok(el.has('pop-run'));
});

test('同 token 的后续 tick 不得重开动画（不 clear、不摘 pop-run）', () => {
  const state = createFocusPopState();
  const target = mockEl();
  const other = mockEl();
  const ev = () => ({ mode: 'block', token: 7, target, allEls: [target, other] });

  const first = applyFocusPop(state, ev());
  assert.strictEqual(first.restart, true);
  assert.strictEqual(first.cleared, true);
  assert.ok(target.has('pop') && target.has('pop-run'));
  const afterFirst = target.stats();

  const second = applyFocusPop(state, ev());
  assert.strictEqual(second.restart, false);
  assert.strictEqual(second.cleared, false);
  assert.strictEqual(second.kept, true);
  const afterSecond = target.stats();
  // 后续 tick 不得再 remove/add pop-run
  assert.strictEqual(afterSecond.removePopRun, afterFirst.removePopRun);
  assert.strictEqual(afterSecond.addPopRun, afterFirst.addPopRun);
  assert.ok(target.has('pop') && target.has('pop-run'));
  assert.ok(!other.has('pop') && !other.has('pop-run'));

  const third = applyFocusPop(state, ev());
  assert.strictEqual(third.kept, true);
  assert.strictEqual(target.stats().addPopRun, afterFirst.addPopRun);
});

test('换 token 才 clear 并重开', () => {
  const state = createFocusPopState();
  const a = mockEl();
  const b = mockEl();
  applyFocusPop(state, { mode: 'block', token: 1, target: a, allEls: [a, b] });
  assert.ok(a.has('pop-run'));
  const r = applyFocusPop(state, { mode: 'block', token: 2, target: b, allEls: [a, b] });
  assert.strictEqual(r.restart, true);
  assert.ok(!a.has('pop') && !a.has('pop-run'));
  assert.ok(b.has('pop') && b.has('pop-run'));
});

test('mode none / scanning 会 clearPop', () => {
  const state = createFocusPopState();
  const el = mockEl();
  applyFocusPop(state, { mode: 'block', token: 3, target: el, allEls: [el] });
  applyFocusPop(state, { mode: 'none', allEls: [el] });
  assert.ok(!el.has('pop') && !el.has('pop-run'));
  assert.strictEqual(state.lastToken, -1);

  applyFocusPop(state, { mode: 'block', token: 4, target: el, allEls: [el] });
  applyFocusPop(state, { mode: 'scanning', allEls: [el] });
  assert.ok(!el.has('pop-run'));
});

console.log('passed ' + passed);
process.exit(0);
