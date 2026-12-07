const assert = require('assert')
const Module = require('module')

// ---- 假时钟 ----
let now = 1_000_000
const timers = new Map()
let timerSeq = 1
const realDateNow = Date.now.bind(Date)
const realSetTimeout = global.setTimeout
const realClearTimeout = global.clearTimeout

function installFakeTimers() {
  now = 1_000_000
  timers.clear()
  Date.now = () => now
  global.setTimeout = (fn, ms = 0) => {
    const id = timerSeq++
    timers.set(id, { fn, at: now + Number(ms) })
    return id
  }
  global.clearTimeout = (id) => { timers.delete(id) }
}

function advance(ms) {
  const target = now + ms
  while (true) {
    let next = null
    for (const [id, t] of timers) {
      if (t.at <= target && (!next || t.at < next.at)) next = { id, ...t }
    }
    if (!next) { now = target; return }
    now = next.at
    timers.delete(next.id)
    next.fn()
  }
}

function restoreTimers() {
  Date.now = realDateNow
  global.setTimeout = realSetTimeout
  global.clearTimeout = realClearTimeout
  timers.clear()
}

// ---- mock electron / win32 / Translator（tool.js 顶层会 require）----
const electronMock = {
  BrowserWindow: class {
    constructor() { this.webContents = { once() {}, send() {} } }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    showInactive() {}
    setBounds() {}
    loadFile() {}
    isDestroyed() { return false }
    destroy() {}
    on() {}
  },
  screen: {
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  ipcMain: { on() {} },
}

const origRequire = Module.prototype.require
Module.prototype.require = function (id) {
  if (id === 'electron') return electronMock
  if (id === '../_lib/win32') return { excludeFromCapture() {} }
  if (id === '../screen-translate/translator') {
    return {
      Translator: class {
        peek(t) { return t }
        async translate(t) { return t }
        flushCacheNow() {}
      },
    }
  }
  return origRequire.apply(this, arguments)
}

installFakeTimers()
const tool = require('./tool')
Module.prototype.require = origRequire

let passed = 0
function test(name, fn) {
  tool._resetForTest()
  fn()
  passed++
  console.log('ok  ' + name)
}

const PAUSE_MS = 1300
const HOLD_MS = 1500

test('连续说话、未停顿：同一句可以继续变长', () => {
  tool._onText('hello')
  const id1 = tool._getState().cur.id
  assert.strictEqual(tool._getState().cur.src, 'hello')
  assert.strictEqual(tool._getState().cur.done, false)

  tool._onText('hello world')
  const st = tool._getState()
  assert.strictEqual(st.cur.id, id1, '未停顿应保持同一句 id')
  assert.strictEqual(st.cur.src, 'hello world')
  assert.strictEqual(st.cur.done, false)
})

test('停顿 PAUSE_MS 后再来新词：必须是新的一句，不能接到上一句后面', () => {
  tool._onText('hello world')
  const id1 = tool._getState().cur.id
  assert.strictEqual(tool._getState().cur.done, false)

  advance(PAUSE_MS + 1)
  assert.strictEqual(tool._getState().cur.done, true, '停顿后应标成说完')
  assert.strictEqual(tool._getState().cur.id, id1)
  assert.strictEqual(tool._getState().cur.src, 'hello world')

  // 挂够 HOLD 再来新词，避免被 hold 排队挡住断言
  advance(HOLD_MS + 1)
  tool._onText('hello world everyone')
  const st = tool._getState()
  assert.notStrictEqual(st.cur.id, id1, '停顿后再说应换新 sentId')
  assert.strictEqual(st.cur.src, 'everyone')
  assert.ok(!st.cur.src.startsWith('hello world everyone') || st.cur.src === 'everyone')
})

test('句末标点仍能正常断句', () => {
  tool._onText('Hello world.')
  const st1 = tool._getState()
  assert.strictEqual(st1.cur.src, 'Hello world.')
  assert.strictEqual(st1.cur.done, true)
  const id1 = st1.cur.id

  advance(HOLD_MS + 1)
  tool._onText('Hello world. Next one')
  const st2 = tool._getState()
  assert.notStrictEqual(st2.cur.id, id1)
  assert.strictEqual(st2.cur.src, 'Next one')
  assert.strictEqual(st2.cur.done, false)
})

test('停顿后新句在 HOLD 到期前先排队、到期再换上', () => {
  tool._onText('first phrase')
  const id1 = tool._getState().cur.id
  advance(PAUSE_MS + 1)
  assert.strictEqual(tool._getState().cur.done, true)

  tool._onText('first phrase second phrase')
  const mid = tool._getState()
  assert.strictEqual(mid.cur.id, id1, 'HOLD 未到期仍显示上一句')
  assert.strictEqual(mid.cur.src, 'first phrase')
  assert.ok(tool._getPending(), '新句应进入 pending')
  assert.strictEqual(tool._getPending().text, 'second phrase')

  advance(HOLD_MS + 1)
  const st = tool._getState()
  assert.notStrictEqual(st.cur.id, id1, 'HOLD 到期后换上新句')
  assert.strictEqual(st.cur.src, 'second phrase')
  assert.strictEqual(tool._getPending(), null)
})

restoreTimers()
console.log('passed ' + passed)
process.exit(0)
