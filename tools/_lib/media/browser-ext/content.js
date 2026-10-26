// 扩展的内容脚本（ISOLATED world，每个 frame 一份）：hook.js 和扩展后台（sw.js）之间的传话筒。
// - 每秒把 hook.js 报的缓存状态（加上地址 / 标题）经长连接发给后台，后台转给工具箱；顶层 frame 可见时没视频也报（工具箱靠它认出是哪个标签页）。
// - 工具箱要保存时（后台下发 dump），按批向 hook.js 取数据，base64 后一批一批交给后台 POST 给工具箱，等回执再取下一批。
// 扩展重新加载后旧实例会变孤儿（chrome.runtime 失效），新实例注入时先把旧的撤掉。
(() => {
  if (window.__tbxIsoStop) try { window.__tbxIsoStop() } catch {}
  const top = window === window.top
  let port = null, last = null, dead = false
  const waits = new Map(), acks = new Map()
  let seq = 0

  function connect() {
    if (dead) return
    try { port = chrome.runtime.connect({ name: 'tbx' }) } catch { return stop() }
    port.onMessage.addListener(onPort)
    beat()   // 连上先报一次：没有视频的后台标签页不报信，后台就不会给它发 tick
    port.onDisconnect.addListener(() => {
      port = null
      for (const f of acks.values()) f(false)
      acks.clear()
      if (!chrome.runtime || !chrome.runtime.id) stop(); else setTimeout(connect, 1000)
    })
  }
  const send = (m) => { if (port) try { port.postMessage(m) } catch {} }

  function onWin(e) {
    const d = e.data
    if (e.source !== window || !d || d.__tbx !== 'up') return
    if (d.type === 'status') last = d.s
    else if (d.type === 'reply') { const f = waits.get(d.req); if (f) { waits.delete(d.req); f(d) } }
  }
  function ask(o, ms = 20000) {
    return new Promise((resolve, reject) => {
      const req = Math.random().toString(36).slice(2)
      const tm = setTimeout(() => { waits.delete(req); reject(new Error('页面没回应')) }, ms)
      waits.set(req, (d) => { clearTimeout(tm); d.error ? reject(new Error(d.error)) : resolve(d) })
      window.postMessage({ __tbx: 'down', req, ...o }, '*')
    })
  }
  const toB64 = (buf) => new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => { const s = fr.result; resolve(s.slice(s.indexOf(',') + 1)) }
    fr.onerror = () => reject(fr.error)
    fr.readAsDataURL(new Blob([buf]))
  })
  function sendChunk(job, t, b64) {
    return new Promise((resolve, reject) => {
      const s = ++seq
      const tm = setTimeout(() => { acks.delete(s); reject(new Error('工具箱没回应')) }, 60000)
      acks.set(s, (ok) => { clearTimeout(tm); ok ? resolve() : reject(new Error('工具箱没收到数据')) })
      send({ k: 'chunk', job, t, b64, seq: s })
    })
  }

  let dumping = false
  async function dump(c) {
    if (dumping) return
    dumping = true
    try {
      const meta = await ask({ cmd: 'meta', ms: c.ms })
      send({ k: 'meta', job: c.job, tracks: meta.tracks })
      for (const tr of meta.tracks) {
        let i = 0
        while (i < tr.n) {
          const b = await ask({ cmd: 'batch', ms: c.ms, t: tr.t, key: tr.key, i })
          await sendChunk(c.job, tr.t, await toB64(b.data))
          i = b.next
        }
      }
      send({ k: 'done', job: c.job })
    } catch (e) {
      send({ k: 'done', job: c.job, error: String(e && e.message || e) })
    } finally { dumping = false }
  }

  function onPort(m) {
    if (m.k === 'ack') { const f = acks.get(m.seq); if (f) { acks.delete(m.seq); f(m.ok) } }
    else if (m.k === 'cmd') {
      const c = m.c
      if (c.cmd === 'dump') dump(c)
      else if (c.cmd === 'speed') window.postMessage({ __tbx: 'down', cmd: 'speed', on: !!c.on, ms: c.ms }, '*')
    } else if (m.k === 'tick') beat()
  }

  // ---- 视频标题（文件名用）----
  // 在这里取而不是 hook.js：扩展更新后 content.js 会被重新注入，hook.js 却是页面里先装的那份一直顶着（有缓存数据，换不掉），
  // 新的取标题逻辑放 hook 里要等用户刷新页面才生效（2026-10 实测扩展升级后文件名还是整站名）。DOM 在这边一样能读。
  // 信息流页面（抖音精选 / 推荐）的标签页标题是整站名，所以从正在看的视频元素往外找说明文字。
  const TITLE_SEL = ['[data-e2e="video-desc"]', '[data-e2e*="title"]', '[data-e2e*="desc"]', 'h1', '[class*="title" i]', '[class*="desc" i]']
  const textOf = (e) => String(e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim()
  function visArea(v) {
    const r = v.getBoundingClientRect()
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0), h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)
    return w > 0 && h > 0 ? w * h : 0
  }
  function videoTitle() {
    try {
      const ms = navigator.mediaSession && navigator.mediaSession.metadata
      if (ms && ms.title && ms.title.trim().length >= 2) return ms.title.trim()
    } catch {}
    // 抖音信息流：当前这一格
    const act = document.querySelector('[data-e2e="feed-active-video"] [data-e2e="video-desc"]')
    if (act && textOf(act).length >= 2) return textOf(act)
    let v = null, bs = 0
    for (const x of document.querySelectorAll('video')) {
      const sc = visArea(x) * (x.paused ? 1 : 4)
      if (sc > bs) { bs = sc; v = x }
    }
    let el = v
    for (let i = 0; i < 10 && el && el.parentElement; i++) {
      el = el.parentElement
      if (el === document.body) break
      for (const sel of TITLE_SEL) {
        for (const c of el.querySelectorAll(sel)) {
          const t = textOf(c)
          if (t.length < 4 || t.length > 300 || !c.getClientRects().length) continue
          // 播放器控制条 / 设置菜单里的标签也常叫 xx-title（B 站实测拿到"优先使用播放器内置策略播放"），跳过
          const ctl = c.closest('[class*="ctrl" i],[class*="control" i],[class*="setting" i],[class*="menu" i],[class*="popup" i],[class*="tooltip" i],[class*="dialog" i]')
          if (ctl && el.contains(ctl) && ctl !== el) continue
          return t
        }
      }
    }
    return ''
  }

  // 节拍来自扩展后台的 tick（每秒一次），不用页面里的定时器：网页会把定时器清掉（见 hook.js tick）。
  // 先让 hook 报一次新状态，再把上一拍拿到的状态发出去（晚一秒无所谓）
  function beat() {
    window.postMessage({ __tbx: 'down', cmd: 'tick' }, '*')
    const visible = document.visibilityState === 'visible'
    if (!last && !(top && visible)) return
    let media = last
    if (media && media.video) {
      let t = ''
      try { t = videoTitle() } catch {}
      media = { ...media, video: { ...media.video, title: t || media.video.title || '' } }
    }
    send({ k: 'status', s: { top, visible, url: location.href, title: top ? document.title : '', media } })
  }

  function stop() {
    dead = true
    window.removeEventListener('message', onWin)
    try { port && port.disconnect() } catch {}
    port = null
  }
  window.__tbxIsoStop = stop
  window.addEventListener('message', onWin)
  connect()
})()
