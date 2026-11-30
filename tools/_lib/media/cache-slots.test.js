// 仓位与窗口错位的代码层自测：node tools/_lib/media/cache-slots.test.js
const assert = require('assert')
const {
  MAX_CACHE_VISIBLE,
  MAX_CACHE_HEADLESS,
  STAGGER_PX,
  createCacheSlots,
  clampBoundsToWorkArea,
  staggerBounds,
  almostSameOrigin,
} = require('./cache-slots')

const wa = [{ x: 0, y: 0, width: 1920, height: 1080 }]
let passed = 0
function test(name, fn) {
  const r = fn()
  if (r && typeof r.then === 'function') {
    return r.then(() => { passed++; console.log('ok  ' + name) })
  }
  passed++
  console.log('ok  ' + name)
}

async function run() {
  await test('默认上限是可见 3 / 无头 1', () => {
    const s = createCacheSlots()
    assert.strictEqual(s.maxVisible, MAX_CACHE_VISIBLE)
    assert.strictEqual(s.maxHeadless, MAX_CACHE_HEADLESS)
    assert.strictEqual(MAX_CACHE_VISIBLE, 3)
    assert.strictEqual(MAX_CACHE_HEADLESS, 1)
  })

  await test('可见最多 3 个，第 4 个 tryAcquire 失败', () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(!s.tryAcquire('visible'))
    assert.strictEqual(s.counts().visible, 3)
    s.release('visible')
    assert.strictEqual(s.counts().visible, 2)
    assert.ok(s.tryAcquire('visible'))
    assert.strictEqual(s.counts().visible, 3)
  })

  await test('无头一次只能占 1 个名额', () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('headless'))
    assert.ok(!s.tryAcquire('headless'))
    s.release('headless')
    assert.ok(s.tryAcquire('headless'))
  })

  await test('无头和可见互不占对方名额，可以同时进行', () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('headless'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(!s.tryAcquire('visible'))
    assert.ok(!s.tryAcquire('headless'))
    const c = s.counts()
    assert.strictEqual(c.visible, 3)
    assert.strictEqual(c.headless, 1)
  })

  await test('wantsVisible 看 preferVisible / showSignal', () => {
    const s = createCacheSlots()
    assert.ok(!s.wantsVisible({}))
    assert.ok(!s.wantsVisible(null))
    assert.ok(s.wantsVisible({ preferVisible: true }))
    assert.ok(s.wantsVisible({ showSignal: true }))
    assert.ok(!s.wantsVisible({ preferVisible: false, showSignal: false }))
  })

  await test('同一条目从无头切到可见：名额转移', async () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('headless'))
    // 另外 3 个可见已占满时，转移要等一个可见名额
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    let done = false
    const p = s.transfer('headless', 'visible', () => false).then((ok) => { done = ok; return ok })
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(!done)
    assert.strictEqual(s.counts().headless, 0) // 已经放下无头名额
    assert.strictEqual(s.counts().visible, 3)
    s.release('visible')
    const ok = await p
    assert.ok(ok)
    assert.strictEqual(s.counts().headless, 0)
    assert.strictEqual(s.counts().visible, 3) // 2 个原可见 + 转移过来的 1 个
  })

  await test('转移时放掉无头后，新的无头任务可以立刻占位', async () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('headless'))
    const p = s.transfer('headless', 'visible', () => false)
    const mid = await p
    assert.ok(mid)
    assert.strictEqual(s.counts().headless, 0)
    assert.strictEqual(s.counts().visible, 1)
    assert.ok(s.tryAcquire('headless'))
  })

  await test('等待可见名额时取消，不漏占名额', async () => {
    const s = createCacheSlots()
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    assert.ok(s.tryAcquire('visible'))
    let canceled = false
    const p = s.transfer('headless', 'visible', () => canceled)
    canceled = true
    s.kick()
    const ok = await p
    assert.ok(!ok)
    assert.strictEqual(s.counts().visible, 3)
    assert.strictEqual(s.counts().headless, 0)
    assert.strictEqual(s.counts().waiting, 0)
    s.release('visible')
    assert.strictEqual(s.counts().visible, 2)
    // 取消后的空位给新任务，而不是已经取消的等待者
    assert.ok(s.tryAcquire('visible'))
  })

  await test('pump 风格：队列里可见和无头按各自名额穿插启动', () => {
    const s = createCacheSlots()
    const queue = [
      { id: 1, preferVisible: false },
      { id: 2, preferVisible: true },
      { id: 3, preferVisible: true },
      { id: 4, preferVisible: false },
      { id: 5, preferVisible: true },
      { id: 6, preferVisible: true },
    ]
    const started = []
    for (let i = 0; i < queue.length; ) {
      const it = queue[i]
      const kind = s.wantsVisible(it) ? 'visible' : 'headless'
      if (!s.tryAcquire(kind)) { i++; continue }
      started.push({ id: it.id, kind })
      queue.splice(i, 1)
    }
    assert.deepStrictEqual(started, [
      { id: 1, kind: 'headless' },
      { id: 2, kind: 'visible' },
      { id: 3, kind: 'visible' },
      { id: 5, kind: 'visible' },
    ])
    // 第 4 条想无头但名额已满，第 6 条想可见但 3 个已满，都还在队列里
    assert.deepStrictEqual(queue.map((x) => x.id), [4, 6])
  })

  await test('钳到工作区内，不会超出屏幕', () => {
    const b = clampBoundsToWorkArea({ left: 1800, top: 1000, width: 1280, height: 860 }, wa)
    assert.ok(b.left >= 0 && b.top >= 0)
    assert.ok(b.left + b.width <= 1920)
    assert.ok(b.top + b.height <= 1080)
    assert.strictEqual(b.width, 1280)
    assert.strictEqual(b.height, 860)
  })

  await test('多个可见窗口从基准错开 48px，且不完全重叠', () => {
    const base = { left: 100, top: 80, width: 960, height: 640 }
    const used = []
    const a = staggerBounds(base, used, wa)
    used.push(a)
    const b = staggerBounds(base, used, wa)
    used.push(b)
    const c = staggerBounds(base, used, wa)
    assert.deepStrictEqual(a, base)
    // 后续窗口相对基准错开（步长 48px），允许斜向或轴向，只要不完全重叠、仍在屏内
    for (const r of [b, c]) {
      const dx = r.left - base.left, dy = r.top - base.top
      assert.ok(dx % STAGGER_PX === 0 && dy % STAGGER_PX === 0, r)
      assert.ok(dx !== 0 || dy !== 0, r)
    }
    assert.ok(!almostSameOrigin(a, b))
    assert.ok(!almostSameOrigin(b, c))
    assert.ok(!almostSameOrigin(a, c))
    for (const r of [a, b, c]) {
      assert.ok(r.left >= 0 && r.top >= 0)
      assert.ok(r.left + r.width <= 1920)
      assert.ok(r.top + r.height <= 1080)
    }
  })

  await test('贴边的大窗口改向空余方向错开，钳位后仍不重叠且在屏内', () => {
    // 1280x860 在 1920x1080 里，水平只剩 640、垂直只剩 220。基准再靠右下会被钳到 (640, 220)
    const base = { left: 800, top: 500, width: 1280, height: 860 }
    const used = []
    const a = staggerBounds(base, used, wa)
    used.push(a)
    const b = staggerBounds(base, used, wa)
    used.push(b)
    const c = staggerBounds(base, used, wa)
    for (const r of [a, b, c]) {
      assert.ok(r.left >= 0 && r.top >= 0, r)
      assert.ok(r.left + r.width <= 1920, r)
      assert.ok(r.top + r.height <= 1080, r)
    }
    assert.ok(!almostSameOrigin(a, b))
    assert.ok(!almostSameOrigin(b, c))
    assert.ok(!almostSameOrigin(a, c))
    // 向右下已经没有空位，应往左上退
    assert.ok(b.left < a.left || b.top < a.top)
  })

  await test('窗口已经和屏幕一样大时只好退回基准（无法不错开）', () => {
    const base = { left: 0, top: 0, width: 1920, height: 1080 }
    const a = staggerBounds(base, [], wa)
    const b = staggerBounds(base, [a], wa)
    assert.deepStrictEqual(a, base)
    assert.deepStrictEqual(b, a)
  })

  console.log('\n' + passed + ' tests passed')
}

run().catch((e) => {
  console.error('FAIL', e)
  process.exit(1)
})
