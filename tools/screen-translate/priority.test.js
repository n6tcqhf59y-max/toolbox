// 鼠标优先：node tools/screen-translate/priority.test.js
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  cursorToPhysical,
  findBlockAt,
  prioritizeQueue,
  rangeCoversY,
  distToRect,
} = require('./priority');
const { Translator } = require('./translator');

let passed = 0;
function test(name, fn) {
  const r = fn();
  if (r && typeof r.then === 'function') {
    return r.then(() => { passed++; console.log('ok  ' + name); });
  }
  passed++;
  console.log('ok  ' + name);
}

async function run() {
  await test('cursorToPhysical：扣掉显示器原点再乘缩放', () => {
    const p = cursorToPhysical({ x: 110, y: 220 }, { x: 10, y: 20, width: 960, height: 540 }, 2);
    assert.strictEqual(p.x, 200);
    assert.strictEqual(p.y, 400);
  });

  await test('cursorToPhysical：sf 缺省为 1', () => {
    const p = cursorToPhysical({ x: 5, y: 6 }, { x: 0, y: 0 }, undefined);
    assert.deepStrictEqual(p, { x: 5, y: 6 });
  });

  await test('findBlockAt：点在框内命中该块', () => {
    const a = { text: 'A', x: 0, y: 0, w: 100, h: 40 };
    const b = { text: 'B', x: 0, y: 80, w: 100, h: 40 };
    assert.strictEqual(findBlockAt([a, b], 50, 20).text, 'A');
    assert.strictEqual(findBlockAt([a, b], 10, 100).text, 'B');
  });

  await test('findBlockAt：稍偏出框仍算最近一块', () => {
    const a = { text: 'A', x: 100, y: 100, w: 200, h: 50 };
    const hit = findBlockAt([a], 95, 125, 16); // 左侧偏出 5px
    assert.ok(hit);
    assert.strictEqual(hit.text, 'A');
    const miss = findBlockAt([a], 50, 125, 16); // 偏出太远
    assert.strictEqual(miss, null);
  });

  await test('findBlockAt：重叠时取面积更小的块', () => {
    const big = { text: 'big', x: 0, y: 0, w: 400, h: 200 };
    const small = { text: 'small', x: 50, y: 50, w: 80, h: 40 };
    assert.strictEqual(findBlockAt([big, small], 60, 60).text, 'small');
  });

  await test('distToRect：框内为 0', () => {
    assert.strictEqual(distToRect(10, 10, { x: 0, y: 0, w: 20, h: 20 }), 0);
  });

  await test('prioritizeQueue：匹配项插到队头且相对序不变', () => {
    const q = [
      { y0: 0, y1: 64, id: 'top' },
      { y0: 64, y1: 128, id: 'mid' },
      { y0: 128, y1: 192, id: 'bot' },
      { y0: 60, y1: 90, id: 'also-mid' },
    ];
    const out = prioritizeQueue(q, r => rangeCoversY(r, 70));
    assert.deepStrictEqual(out.map(r => r.id), ['mid', 'also-mid', 'top', 'bot']);
  });

  await test('prioritizeQueue：无匹配时保持原序', () => {
    const q = [1, 2, 3];
    assert.deepStrictEqual(prioritizeQueue(q, () => false), [1, 2, 3]);
  });

  await test('rangeCoversY：半开区间', () => {
    assert.ok(rangeCoversY({ y0: 10, y1: 20 }, 10));
    assert.ok(rangeCoversY({ y0: 10, y1: 20 }, 19));
    assert.ok(!rangeCoversY({ y0: 10, y1: 20 }, 20));
    assert.ok(!rangeCoversY({ y0: 10, y1: 20 }, 9));
  });

  // Translator 插队：不真正打网络——只看 queue 顺序
  await test('Translator.translate priority：新请求插到队头', () => {
    const cache = path.join(os.tmpdir(), 'st-pri-cache-' + Date.now() + '.json');
    const tr = new Translator({ cacheFile: cache, log: () => {} });
    // 堵住 pump：设巨大 backoff，避免真请求
    tr.backoffUntil = Date.now() + 60 * 60 * 1000;
    tr.translate('first');
    tr.translate('second');
    tr.translate('hover', { priority: true });
    assert.deepStrictEqual(tr.queue, ['hover', 'first', 'second']);
    try { fs.unlinkSync(cache); } catch {}
  });

  await test('Translator.prioritize：已在队列中的文本挪到队头', () => {
    const cache = path.join(os.tmpdir(), 'st-pri-cache2-' + Date.now() + '.json');
    const tr = new Translator({ cacheFile: cache, log: () => {} });
    tr.backoffUntil = Date.now() + 60 * 60 * 1000;
    tr.translate('a');
    tr.translate('b');
    tr.translate('c');
    assert.deepStrictEqual(tr.queue, ['a', 'b', 'c']);
    tr.prioritize('c');
    assert.deepStrictEqual(tr.queue, ['c', 'a', 'b']);
    tr.prioritize('missing'); // 不在队列，无副作用
    assert.deepStrictEqual(tr.queue, ['c', 'a', 'b']);
    try { fs.unlinkSync(cache); } catch {}
  });

  await test('Translator：已缓存的 priority 不入队、直接返回', async () => {
    const cache = path.join(os.tmpdir(), 'st-pri-cache3-' + Date.now() + '.json');
    const tr = new Translator({ cacheFile: cache, log: () => {} });
    tr.cache.set('cached', '已译');
    tr.backoffUntil = Date.now() + 60 * 60 * 1000;
    const zh = await tr.translate('cached', { priority: true });
    assert.strictEqual(zh, '已译');
    assert.deepStrictEqual(tr.queue, []);
    try { fs.unlinkSync(cache); } catch {}
  });

  await test('Translator：无 priority 的 translate 仍按入队顺序（兼容其他入口）', () => {
    const cache = path.join(os.tmpdir(), 'st-pri-cache4-' + Date.now() + '.json');
    const tr = new Translator({ cacheFile: cache, log: () => {} });
    tr.backoffUntil = Date.now() + 60 * 60 * 1000;
    tr.translate('x');
    tr.translate('y');
    tr.translate('z');
    assert.deepStrictEqual(tr.queue, ['x', 'y', 'z']);
    try { fs.unlinkSync(cache); } catch {}
  });

  await test('Translator.prioritize：已 pending 且已从队列取出（在飞）时不得再 unshift 回去', () => {
    const cache = path.join(os.tmpdir(), 'st-pri-cache5-' + Date.now() + '.json');
    const tr = new Translator({ cacheFile: cache, log: () => {} });
    tr.backoffUntil = Date.now() + 60 * 60 * 1000;
    tr.translate('inflight');
    tr.translate('queued');
    assert.deepStrictEqual(tr.queue, ['inflight', 'queued']);
    // 模拟 pump() 已把 inflight 从队列 shift 走，请求还在飞，仍在 pending
    const taken = tr.queue.shift();
    assert.strictEqual(taken, 'inflight');
    assert.ok(tr.pending.has('inflight'));
    assert.deepStrictEqual(tr.queue, ['queued']);
    tr.prioritize('inflight');
    assert.ok(!tr.queue.includes('inflight'), '不得把在飞的文本再插回队头');
    assert.deepStrictEqual(tr.queue, ['queued']);
    try { fs.unlinkSync(cache); } catch {}
  });

  console.log('passed ' + passed);
  process.exit(0);
}

run().catch(e => { console.error(e); process.exit(1); });
