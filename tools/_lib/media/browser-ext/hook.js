// 跑在网页自己的 JS 环境里（MAIN world，document_start，每个 frame 一份）。
// 网页播放器（B 站、hls.js、dash.js、shaka…）是用 MediaSource 一段一段把视频数据喂给 <video> 的：
// 这里截住 SourceBuffer.appendBuffer，每喂一段就复制一份留在页面内存里 —— 这就是"页面的视频缓存"。
// 工具箱要保存时，content.js 来按批取走（经扩展后台转给本机 127.0.0.1 上的工具箱），工具箱再拼成 mp4。
//
// 数据组织：MediaSource（一个播放器实例，广告常是另一个）→ track（每个 SourceBuffer：画面 / 声音 / 混合）
//   → group（同一份初始化段 = 同一清晰度；切清晰度会换初始化段，回切再并回原来的组）→ recs（媒体段 + 当时的 timestampOffset）
// 和 content.js 用 window.postMessage 通信：上行 { __tbx:'up', type:'status'|'reply' }，下行 { __tbx:'down', cmd }。
(() => {
  if (window.__tbxHook) return
  window.__tbxHook = 1

  const LIMIT = 2.5 * 1024 ** 3   // 页面里最多留这么多，超了就不再收（标 full）
  const S = { ms: [], total: 0, full: false, late: document.readyState !== 'loading', seq: 0 }
  const msOf = new WeakMap()      // MediaSource（或钩子之前就建好的 SourceBuffer 本身）→ 记录
  const trOf = new WeakMap()      // SourceBuffer → track
  let lastPlayed = null           // 最近一次 play() 的媒体元素（new Audio() 这种不在 DOM 里的也算）

  const kindOf = (mime) => {
    mime = String(mime || '').toLowerCase()
    if (mime.startsWith('audio/')) return 'audio'
    const c = (/codecs\s*=\s*"?([^"]*)/.exec(mime) || [])[1] || ''
    const a = /mp4a|opus|vorbis|ac-3|ec-3|flac|mp3/.test(c), v = /avc|hev|hvc|vp0?[89]|av01|dvh/.test(c)
    return a && v ? 'av' : a && !v && c ? 'audio' : 'video'
  }
  function msRec(key, obj) {
    let r = msOf.get(key)
    if (!r) { r = { id: ++S.seq, obj, tracks: [] }; msOf.set(key, r); S.ms.push(r) }
    return r
  }
  function newTrack(sb, ms, mime) {
    const m = ms ? msRec(ms, ms) : msRec(sb, null)
    const t = { t: m.tracks.length, sb, mime: mime || '', kind: kindOf(mime), groups: new Map(), cur: null, bytes: 0, cov: [], mode: '' }
    m.tracks.push(t)
    trOf.set(sb, t)
    return t
  }

  // ---- 钩子 ----
  const MSE = window.MediaSource || window.ManagedMediaSource
  if (MSE && window.SourceBuffer) {
    const origAdd = MSE.prototype.addSourceBuffer
    MSE.prototype.addSourceBuffer = function (mime) {
      const sb = origAdd.apply(this, arguments)
      try { newTrack(sb, this, String(mime)) } catch {}
      return sb
    }
    const SB = window.SourceBuffer.prototype
    const origAppend = SB.appendBuffer
    SB.appendBuffer = function (data) {
      try { capture(this, data) } catch {}
      return origAppend.apply(this, arguments)
    }
    if (SB.changeType) {
      const origChange = SB.changeType
      SB.changeType = function (mime) {
        try { const t = trOf.get(this); if (t) { t.mime = String(mime); t.kind = kindOf(mime) } } catch {}
        return origChange.apply(this, arguments)
      }
    }
  }
  // 记下每个 MediaSource 挂在哪个 <video> 上：抖音这类信息流一页好几个播放器（在预加载下一个视频），
  // 不认清就会把别的视频当成正在看的（2026-10 实测：9 分钟的视频显示成 39 分钟、倍速推不动）
  if (MSE) {
    const origCreate = URL.createObjectURL
    URL.createObjectURL = function (obj) {
      const u = origCreate.apply(this, arguments)
      try { if (obj instanceof MSE) msRec(obj, obj).url = u } catch {}
      return u
    }
  }
  const origPlay = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () {
    lastPlayed = this
    return origPlay.apply(this, arguments)
  }

  // 初始化段有多长：mp4 = 从 ftyp/moov 开头到 moov 结束；webm = EBML 头到第一个 Cluster 前。不是初始化段返回 0
  function initLength(b) {
    if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
      for (let i = 4; i + 4 <= b.length; i++) if (b[i] === 0x1f && b[i + 1] === 0x43 && b[i + 2] === 0xb6 && b[i + 3] === 0x75) return i
      return b.length
    }
    if (b.length < 8) return 0
    const ty = (p) => String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7])
    if (ty(0) !== 'ftyp' && ty(0) !== 'moov') return 0
    let p = 0
    while (p + 8 <= b.length) {
      let size = b[p] * 16777216 + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3]
      if (size === 1 && p + 16 <= b.length) size = Number(new DataView(b.buffer, b.byteOffset + p + 8, 8).getBigUint64(0))
      else if (size === 0) size = b.length - p
      if (size < 8) return b.length
      const t = ty(p)
      p += size
      if (t === 'moov') return Math.min(p, b.length)
    }
    return b.length
  }
  function hash(b) {
    let h = 0x811c9dc5
    for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) }
    return b.length + ':' + (h >>> 0).toString(36)
  }
  function view(d) {
    if (d instanceof ArrayBuffer) return new Uint8Array(d)
    if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
    return null
  }
  function capture(sb, data) {
    if (S.full) return
    const v = view(data)
    if (!v || !v.byteLength) return
    const t = trOf.get(sb) || newTrack(sb, null, '')
    const copy = v.slice()   // 播放器常复用同一块内存，必须复制
    let tso = 0
    try { tso = sb.timestampOffset || 0; t.mode = sb.mode } catch {}
    const n = initLength(copy)
    let media = copy
    if (n > 0) {
      const init = copy.subarray(0, n)
      const key = hash(init)
      let g = t.groups.get(key)
      if (!g) { g = { key, init, recs: [], bytes: 0 }; t.groups.set(key, g) }
      t.cur = g
      media = n < copy.length ? copy.subarray(n) : null
    }
    if (!media) return
    let g = t.cur
    if (!g) { g = { key: 'noinit', init: null, recs: [], bytes: 0 }; t.groups.set('noinit', g); t.cur = g }  // 钩子装晚了，没见到初始化段
    g.recs.push({ d: media, o: tso })
    g.bytes += media.length; t.bytes += media.length; S.total += media.length
    if (S.total > LIMIT) S.full = true
  }

  // ---- 缓存覆盖了哪些时间：每秒把 SourceBuffer.buffered 并进来（播放器会删掉播过的，这里只增不减）----
  function addRange(list, s, e) {
    if (!(e - s > 0.05)) return
    list.push([s, e])
    list.sort((a, b) => a[0] - b[0])
    for (let i = 1; i < list.length;) {
      if (list[i][0] <= list[i - 1][1] + 0.3) { list[i - 1][1] = Math.max(list[i - 1][1], list[i][1]); list.splice(i, 1) } else i++
    }
  }
  const covSecs = (list) => list.reduce((s, r) => s + r[1] - r[0], 0)
  // 从 x 往后第一个没缓存到的时间点；后面全有了返回 null
  function gapFrom(list, x, dur) {
    let cur = x
    for (const r of list) {
      if (r[1] <= cur) continue
      if (r[0] > cur + 0.5) return cur
      cur = Math.max(cur, r[1])
    }
    // MediaSource 的 duration 常比实际数据长一点（B 站 213 秒的片子数据到 211.96），差 1.5 秒以内算到头了
    return dur && cur < dur - Math.max(1.5, dur * 0.005) ? cur : null
  }
  // 一个播放器的画面、声音各自缓存到哪不一样（实测 B 站倍速时声音会漏一段），取所有轨道里最早的缺口
  function msGap(m, from, dur) {
    let g = null
    for (const t of m.tracks) {
      if (!t.bytes) continue
      const x = gapFrom(t.cov, from, dur)
      if (x != null && (g == null || x < g)) g = x
    }
    return g
  }
  function sample() {
    for (const m of S.ms) for (const t of m.tracks) {
      let r
      try { r = t.sb.buffered } catch { continue }   // SourceBuffer 已经被移除
      for (let i = 0; i < r.length; i++) addRange(t.cov, r.start(i), r.end(i))
    }
  }

  const fin = (x) => (Number.isFinite(x) && x > 0 ? x : 0)
  // 正在看的那个：屏幕上露出面积最大的，正在播的加倍；都看不见时退回最近 play() 过的（不在 DOM 里的 new Audio() 也算）
  function visArea(v) {
    const r = v.getBoundingClientRect()
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0), h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)
    return w > 0 && h > 0 ? w * h : 0
  }
  function mainEl() {
    let best = null, bs = 0
    for (const v of document.querySelectorAll('video')) {
      const sc = visArea(v) * (v.paused ? 1 : 4)
      if (sc > bs) { bs = sc; best = v }
    }
    if (best) return best
    if (lastPlayed && (lastPlayed.isConnected || !lastPlayed.paused)) return lastPlayed
    return document.querySelector('video') || document.querySelector('audio')
  }
  // 这个 MediaSource 挂在哪个媒体元素上（blob 地址对得上，或 srcObject 就是它）
  function elOf(m) {
    if (!m.obj) return null
    for (const v of document.querySelectorAll('video, audio')) {
      try { if ((m.url && v.currentSrc === m.url) || v.srcObject === m.obj) return v } catch {}
    }
    if (lastPlayed && m.url && lastPlayed.currentSrc === m.url) return lastPlayed
    return null
  }
  // 正在看的视频的标题。信息流页面（抖音精选等）的标签页标题是整站名（「抖音精选电脑版 - …」），
  // 所以从视频元素往外一层层找说明文字：抖音 data-e2e="video-desc"，其它站常见的 title / desc 类名、h1
  const TITLE_SEL = ['[data-e2e="video-desc"]', '[data-e2e*="title"]', '[data-e2e*="desc"]', 'h1', '[class*="title" i]', '[class*="desc" i]']
  const textOf = (e) => String(e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim()
  function videoTitle(v) {
    try {
      const ms = navigator.mediaSession && navigator.mediaSession.metadata
      if (ms && ms.title && ms.title.trim().length >= 2) return ms.title.trim()
    } catch {}
    let el = v
    for (let i = 0; i < 10 && el && el.parentElement; i++) {
      el = el.parentElement
      if (el === document.body) break
      for (const sel of TITLE_SEL) {
        for (const c of el.querySelectorAll(sel)) {
          const t = textOf(c)
          if (t.length >= 4 && t.length <= 300 && c.getClientRects().length) return t
        }
      }
    }
    return ''
  }
  function status() {
    const v = mainEl()
    const vdur = v ? fin(v.duration) : 0
    const ms = S.ms.filter((m) => m.tracks.some((t) => t.bytes)).map((m) => {
      const el = elOf(m)
      let dur = el ? fin(el.duration) : 0   // 元素的时长准；MediaSource.duration 有的网站会设得很大
      if (!dur) try { dur = m.obj ? fin(m.obj.duration) : 0 } catch {}
      return {
        id: m.id, dur: dur || vdur, main: !!el && el === v, attached: !!el,
        tracks: m.tracks.filter((t) => t.bytes).map((t) => ({
          t: t.t, kind: t.kind, mime: t.mime, bytes: t.bytes, cov: covSecs(t.cov),
          noinit: t.groups.size === 1 && t.groups.has('noinit'),
        })),
      }
    })
    if (!ms.length && !v) return null
    const src = v ? v.currentSrc || '' : ''
    return {
      ms, late: S.late, full: S.full, speed: !!speed,
      video: v ? {
        tag: v.tagName.toLowerCase(), src: /^https?:/i.test(src) ? src : '', blob: /^blob:/i.test(src), title: videoTitle(v),
        dur: vdur, t: v.currentTime, paused: v.paused, drm: !!v.mediaKeys, w: v.videoWidth || 0, h: v.videoHeight || 0,
      } : null,
    }
  }

  // ---- 倍速缓存：静音 16 倍速从第一个没缓存到的地方播，播完整段恢复原样并暂停 ----
  // 还没开始播（没有 MediaSource）也能开：先静音倍速播起来，播放器建了 MediaSource 再按它的缺口走
  let speed = null
  const msBytes = (m) => m.tracks.reduce((s, t) => s + t.bytes, 0)
  function speedMs() {
    return S.ms.find((x) => x.id === speed.msId) ||
      S.ms.filter((x) => msBytes(x)).sort((a, b) => msBytes(b) - msBytes(a))[0] || null
  }
  function speedTick() {
    if (!speed) return
    const v = speed.v, m = speedMs()
    if (!m) {
      if (!v.muted) v.muted = true
      if (v.playbackRate !== 16) try { v.playbackRate = 16 } catch {}
      if (v.paused) v.play().catch(() => {})
      return
    }
    const gap = msGap(m, 0, fin(v.duration))
    if (gap == null) return stopSpeed()   // 缓存到头了（一般这时还没播到结尾）
    // 在缺口前面，或者当前位置往后已经全缓存了（缺口在前头）→ 跳到缺口
    if (v.ended || v.currentTime < gap - 1 || msGap(m, v.currentTime, fin(v.duration)) == null) seekGap(gap)
    const rate = rateFor(v)
    if (v.playbackRate !== rate) try { v.playbackRate = rate } catch {}
    if (!v.muted) v.muted = true
    if (v.paused) v.play().catch(() => {})
  }
  function seekGap(gap) {
    if (++speed.seeks > 30) return stopSpeed()   // 一直缓不上（尾巴上差一截之类），别来回跳
    try { speed.v.currentTime = gap } catch {}
  }
  // 别让它播到结尾：B 站这类网站一 ended 就自动连播下一个（整个页面换掉）。16 倍速一秒走 16 秒，
  // 每秒查一次赶不上，所以挂在 timeupdate（约 4 次/秒）上：最后 8 秒降回 1 倍速，离结尾 1.2 秒停下暂停
  const rateFor = (v) => (fin(v.duration) && fin(v.duration) - v.currentTime < 8 ? 1 : 16)
  function onTime() {
    if (!speed) return
    const v = speed.v, d = fin(v.duration)
    if (!d) return
    if (d - v.currentTime < 1.2) {
      const m = speedMs(), gap = m ? msGap(m, 0, d) : null
      gap == null || gap > d - 1.5 ? stopSpeed() : seekGap(gap)
    }
    else if (v.playbackRate > rateFor(v)) try { v.playbackRate = rateFor(v) } catch {}
  }
  function startSpeed(msId) {
    const m = S.ms.find((x) => x.id === msId)
    const v = (m && elOf(m)) || mainEl()
    if (!v) return
    if (!speed) { speed = { v, rate: v.playbackRate, muted: v.muted, seeks: 0 }; v.addEventListener('timeupdate', onTime) }
    speed.msId = msId
    speedTick()
  }
  function stopSpeed() {
    if (!speed) return
    const { v, rate, muted } = speed
    speed = null
    v.removeEventListener('timeupdate', onTime)
    try { v.pause(); v.playbackRate = rate; v.muted = muted } catch {}
  }

  // ---- 取数据：按批（约 4MB）打包，每条前面 16 字节头 [float64 timestampOffset][uint32 长度][uint32 1=初始化段] ----
  function bestGroup(t) {
    // 有初始化段的优先（没有的拼不成文件），同样有 / 没有时取数据最多的（= 看得最久的清晰度）
    let best = null
    for (const g of t.groups.values()) {
      if (!g.bytes) continue
      if (!best || (g.init && !best.init) || (!!g.init === !!best.init && g.bytes > best.bytes)) best = g
    }
    return best
  }
  function meta(msId) {
    const m = S.ms.find((x) => x.id === msId)
    if (!m) return { error: '页面里的缓存已经没了（刷新过页面？）' }
    return {
      tracks: m.tracks.filter((t) => t.bytes).map((t) => {
        const g = bestGroup(t)
        return { t: t.t, kind: t.kind, mime: t.mime, mode: t.mode, key: g.key, n: g.recs.length + (g.init ? 1 : 0), bytes: g.bytes + (g.init ? g.init.length : 0) }
      }),
    }
  }
  function batch(msId, ti, key, i) {
    const m = S.ms.find((x) => x.id === msId)
    const t = m && m.tracks.find((x) => x.t === ti)
    const g = t && t.groups.get(key)
    if (!g) return { error: '缓存已经没了' }
    const items = g.init ? [{ d: g.init, o: 0, f: 1 }].concat(g.recs) : g.recs
    const pick = []
    let size = 0, j = i
    while (j < items.length && (size < 4 * 1024 * 1024 || !pick.length)) { pick.push(items[j]); size += 16 + items[j].d.length; j++ }
    const buf = new ArrayBuffer(size), dv = new DataView(buf), u = new Uint8Array(buf)
    let p = 0
    for (const r of pick) {
      dv.setFloat64(p, r.o || 0, true); dv.setUint32(p + 8, r.d.length, true); dv.setUint32(p + 12, r.f ? 1 : 0, true)
      u.set(r.d, p + 16); p += 16 + r.d.length
    }
    return { data: buf, next: j }
  }

  window.addEventListener('message', (e) => {
    const d = e.data
    if (e.source !== window || !d || d.__tbx !== 'down') return
    let r = null
    try {
      if (d.cmd === 'meta') r = meta(d.ms)
      else if (d.cmd === 'batch') r = batch(d.ms, d.t, d.key, d.i)
      else if (d.cmd === 'speed') { d.on ? startSpeed(d.ms) : stopSpeed(); return }
      else if (d.cmd === 'tick') { tick(); return }
      else return
    } catch (err) { r = { error: String(err && err.message || err) } }
    const msg = { __tbx: 'up', type: 'reply', req: d.req, ...r }
    window.postMessage(msg, '*', r && r.data ? [r.data] : [])
  })

  // 每秒一次的活（并缓存时间段、倍速、报状态）由 content.js 收到扩展后台的 tick 时叫过来做。
  // 不自己 setInterval：抖音这类页面加载时会把所有定时器清掉（反调试），钩子的定时器一死，
  // 状态停在"0 缓存"、倍速也不动了（2026-10 实测）。扩展后台的定时器网页碰不到。
  function tick() {
    try { sample(); speedTick() } catch {}
    let s = null
    try { s = status() } catch {}
    window.postMessage({ __tbx: 'up', type: 'status', s }, '*')
  }
})()
