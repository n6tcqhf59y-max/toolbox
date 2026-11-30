// 转缓存的仓位和可见窗口错位：纯逻辑，不碰浏览器。
//   可见窗口最多同时 3 个；无头（单例、共用配置目录）一次只跑 1 个。
//   两路互不占对方名额，所以可以同时进行。同一条目从无头切到「显示页面」时，
//   先放掉无头名额再占用可见名额（两边不能同时写同一份缓存）。

const MAX_CACHE_VISIBLE = 3
const MAX_CACHE_HEADLESS = 1
const STAGGER_PX = 48
const SAME_ORIGIN_PX = 16

function createCacheSlots(opts = {}) {
  const maxVisible = opts.maxVisible == null ? MAX_CACHE_VISIBLE : opts.maxVisible
  const maxHeadless = opts.maxHeadless == null ? MAX_CACHE_HEADLESS : opts.maxHeadless
  const onFreed = opts.onFreed || null
  let visible = 0
  let headless = 0
  const waiters = []

  function used(kind) { return kind === 'visible' ? visible : headless }
  function maxOf(kind) { return kind === 'visible' ? maxVisible : maxHeadless }
  function inc(kind) { if (kind === 'visible') visible++; else headless++ }
  function dec(kind) {
    if (kind === 'visible') visible = Math.max(0, visible - 1)
    else headless = Math.max(0, headless - 1)
  }

  function tryAcquire(kind) {
    if (kind !== 'visible' && kind !== 'headless') return false
    if (used(kind) >= maxOf(kind)) return false
    inc(kind)
    return true
  }

  function dropWaiter(entry, result) {
    if (entry.done) return
    entry.done = true
    const i = waiters.indexOf(entry)
    if (i >= 0) waiters.splice(i, 1)
    if (entry.timer) clearInterval(entry.timer)
    entry.resolve(result)
  }

  function kick() {
    for (const w of waiters.slice()) {
      if (w.canceled && w.canceled()) dropWaiter(w, false)
    }
  }

  function wake(kind) {
    kick()
    for (const w of waiters.slice()) {
      if (w.kind !== kind || w.done) continue
      if (w.canceled && w.canceled()) { dropWaiter(w, false); continue }
      if (used(kind) >= maxOf(kind)) return false
      inc(kind)
      dropWaiter(w, true)
      return true
    }
    return false
  }

  function acquire(kind, canceled) {
    if (canceled && canceled()) return Promise.resolve(false)
    if (tryAcquire(kind)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const entry = { kind, resolve, canceled: canceled || (() => false), done: false, timer: null }
      waiters.push(entry)
      entry.timer = setInterval(() => {
        if (entry.done) return
        if (entry.canceled()) dropWaiter(entry, false)
      }, 100)
    })
  }

  function release(kind) {
    if (kind !== 'visible' && kind !== 'headless') return
    dec(kind)
    const woke = wake(kind)
    if (!woke && onFreed) {
      try { onFreed(kind) } catch {}
    }
  }

  // 先放掉 fromKind，再占用 toKind。等待可见名额的切换优先于新排队任务（pump 只用 tryAcquire）。
  async function transfer(fromKind, toKind, canceled) {
    if (!toKind) {
      if (fromKind) release(fromKind)
      return true
    }
    if (fromKind === toKind) return true
    if (fromKind) release(fromKind)
    return acquire(toKind, canceled)
  }

  function counts() {
    return { visible, headless, maxVisible, maxHeadless, waiting: waiters.filter((w) => !w.done).length }
  }

  function wantsVisible(it) { return !!(it && (it.preferVisible || it.showSignal)) }

  return { tryAcquire, acquire, release, transfer, kick, counts, wantsVisible, maxVisible, maxHeadless }
}

function pickWorkArea(b, workAreas) {
  if (!workAreas || !workAreas.length) return null
  let best = workAreas[0], bestScore = -1
  for (const wa of workAreas) {
    const overlapX = Math.max(0, Math.min(b.left + b.width, wa.x + wa.width) - Math.max(b.left, wa.x))
    const overlapY = Math.max(0, Math.min(b.top + b.height, wa.y + wa.height) - Math.max(b.top, wa.y))
    const overlap = overlapX * overlapY
    if (overlap > bestScore) { bestScore = overlap; best = wa }
  }
  if (bestScore > 0) return best
  let bestD = Infinity
  for (const wa of workAreas) {
    const cx = Math.min(Math.max(b.left, wa.x), wa.x + wa.width)
    const cy = Math.min(Math.max(b.top, wa.y), wa.y + wa.height)
    const d = (cx - b.left) ** 2 + (cy - b.top) ** 2
    if (d < bestD) { bestD = d; best = wa }
  }
  return best
}

function clampBoundsToWorkArea(b, workAreas) {
  const wa = pickWorkArea(b, workAreas)
  if (!wa) return { left: b.left, top: b.top, width: b.width, height: b.height }
  const width = Math.min(Math.max(1, b.width), wa.width)
  const height = Math.min(Math.max(1, b.height), wa.height)
  let left = b.left, top = b.top
  if (left + width > wa.x + wa.width) left = wa.x + wa.width - width
  if (top + height > wa.y + wa.height) top = wa.y + wa.height - height
  if (left < wa.x) left = wa.x
  if (top < wa.y) top = wa.y
  return { left, top, width, height }
}

function almostSameOrigin(a, b, tol = SAME_ORIGIN_PX) {
  return Math.abs((a.left || 0) - (b.left || 0)) < tol && Math.abs((a.top || 0) - (b.top || 0)) < tol
}

function staggerBounds(base, used, workAreas, stagger = STAGGER_PX) {
  const origin = clampBoundsToWorkArea(base, workAreas)
  const wa = pickWorkArea(origin, workAreas)
  const isFree = (rect) => !(used || []).some((u) => almostSameOrigin(rect, u))
  if (isFree(origin)) return origin
  if (!wa) return origin

  const maxDX = (wa.x + wa.width) - (origin.left + origin.width)
  const minDX = wa.x - origin.left
  const maxDY = (wa.y + wa.height) - (origin.top + origin.height)
  const minDY = wa.y - origin.top
  const fits = (dx, dy) => dx >= minDX && dx <= maxDX && dy >= minDY && dy <= maxDY
  const dirs = [[1, 1], [1, 0], [0, 1], [-1, -1], [-1, 0], [0, -1], [1, -1], [-1, 1]]
  const steps = Math.max(1, Math.ceil(Math.max(wa.width, wa.height) / Math.max(1, stagger)))
  for (let i = 1; i <= steps; i++) {
    for (const [sx, sy] of dirs) {
      const dx = sx * i * stagger, dy = sy * i * stagger
      if (!fits(dx, dy)) continue
      const cand = { left: origin.left + dx, top: origin.top + dy, width: origin.width, height: origin.height }
      if (isFree(cand)) return cand
    }
  }
  return origin
}

module.exports = {
  MAX_CACHE_VISIBLE,
  MAX_CACHE_HEADLESS,
  STAGGER_PX,
  createCacheSlots,
  clampBoundsToWorkArea,
  staggerBounds,
  almostSameOrigin,
}
