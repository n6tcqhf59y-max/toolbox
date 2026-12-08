// 屏幕翻译：把主屏上的英文盖成中文。
//
// 流水线：ocr-worker.ps1 静止时每 100ms 截一帧，正在滚动时每 32ms 截一帧，按 64px 格子比对哪里变了
//   → 变化停下来 300ms（或持续变化满 1.5s）后，只把变了的那几条横条送 OCR
//   → 行合并成段落（layout.js）→ 必应翻译（translator.js，带落盘缓存）
//   → 透明、点击穿透、排除出截图的全屏浮层（overlay.html）把译文盖在原文位置。
// 浮层排除出截图（WDA_EXCLUDEFROMCAPTURE），所以 OCR 永远看到底下的原文，不会翻自己的译文。
// 悬停不把译文弹出、不提前开译、也不给鼠标下的段落插队。
// 指针停在已经译好的一行上时，就地换成原文；移开恢复译文。空白处没有提示。
// 已经译好的段落（原文、译文、位置、稳定身份）在工具开着时一直留着。
// 屏幕内容滚动时，译文跟着原文走，不先藏起来等下一次识别。
// 滚出屏幕的行不再逐帧盯着，也不再用旧坐标画回去（否则会和当前画面叠成一堆）。
// 译文留在缓存里。滚回来再次认出同一句原文时直接用，不再翻译。只有用户关掉工具才清空。
// 分辨率变化和识别进程重启不清这批缓存。

const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const { BrowserWindow, screen } = require('electron');
const { groupLines, shouldTranslate } = require('./layout');
const { blocksForOverlay } = require('./hover');
const { createCache, zhOf, needsTranslate, remember, applyLineScroll, shiftBlocks, blocksInView, pruneTracked, trimCache, coverLines, clear: clearPlacement } = require('./placement');
const { Translator } = require('./translator');
const { cursorToPhysical, findBlockAt, rangeCoversY, distToRect } = require('./priority');
const { createFocusTracker, resetFocusTracker, stepFocus } = require('./focus');
const { showNotice } = require('../_lib/notice');
const { openPanel } = require('./panel');

const WORKER = path.join(__dirname, 'ocr-worker.ps1');
const SETTLE_MS = 300;        // 画面停止变化多久后才去识别（滚动途中不白识别）
const MAX_WAIT_MS = 1500;     // 一直在变（视频、动画）也最多等这么久
const VK_CONTROL = 0x11;

let ctx = null;
let on = false;
let worker = null, workerInfo = null, crashes = [];
let overlay = null, overlayReady = false;
let translator = null;
let lines = [];               // 屏幕上当前所有 OCR 行（物理像素）
let blocks = [];              // 合并后的段落
let placement = createCache(); // 已译段落。resetState / 显示器变化 / 进程重启都不清，只有 stop 清
let stale = new Set();        // 所在区域刚变过、等重新识别的段落 key
let dirtyRows = new Set(), lastFrameAt = 0, firstDirtyAt = 0;
let ocrQueue = [], ocrBusy = false, reqSeq = 1, reqRanges = new Map();
let focus = createFocusTracker();   // 鼠标对准反馈（跑马灯 / 原文切换 / 状态提示）
let focusErr = new Map();            // text -> 最近一次真实翻译错误
let tickTimer = null, holdTimer = null, renderTimer = null;
let held = false, statusMsg = null, lastStatus = '';
let paused = false, panel = null;   // paused = 小部件上「对当前屏幕关闭翻译」：识别和浮层都停了，工具还开着
let user32 = null;

function u32() {
  if (user32) return user32;
  try {
    const koffi = require('koffi');
    const lib = koffi.load('user32.dll');
    user32 = {
      SetWindowDisplayAffinity: lib.func('bool __stdcall SetWindowDisplayAffinity(intptr_t hWnd, uint32_t dwAffinity)'),
      GetAsyncKeyState: lib.func('int16_t __stdcall GetAsyncKeyState(int vKey)'),
    };
  } catch (e) { log('koffi unavailable: ' + e.message); user32 = {}; }
  return user32;
}

function log(m) { if (ctx) ctx.log('[screen-translate] ' + m); }

const key = b => b.placeId || `${b.text}|${b.x}|${b.y}`;

// ---------- 浮层 ----------

function excludeFromCapture(win) {
  const u = u32();
  if (!u.SetWindowDisplayAffinity) return false;
  const hwnd = Number(win.getNativeWindowHandle().readBigUInt64LE(0));
  return u.SetWindowDisplayAffinity(hwnd, 0x11 /* WDA_EXCLUDEFROMCAPTURE */);
}

function createOverlay() {
  const d = screen.getPrimaryDisplay();
  overlay = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, show: false,
    // sandbox 必须关掉。Electron 20 起渲染进程默认沙箱，preload 的 require 只能加载
    // electron / events / timers / url，require('./hover') 会直接抛 module not found。
    // 这一抛发生在 contextBridge 之前，window.st 根本不会出现，浮层脚本在 onBlocks 处中断，
    // 译文一块都画不出来。页面仍是 contextIsolation，没有 nodeIntegration。
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  // 点击一直穿透。forward 只把移动转给页面，用来判断指针在不在某段文字上（走光 / 「正在翻译」）。
  // 不要改成 false：浮层不能抢走底下窗口的点击，走光和提示也都是 pointer-events: none。
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.setBounds(d.bounds);   // 构造参数在高 DPI 下偶尔差 1px，再设一次
  overlayReady = false;
  overlay.webContents.on('preload-error', (_e, _preloadPath, error) => {
    log('overlay preload failed: ' + (error && error.message ? error.message : error));
  });
  overlay.webContents.once('did-finish-load', () => { overlayReady = true; render(); });
  overlay.loadFile(path.join(__dirname, 'overlay.html'));
  // 隐藏再显示后 Windows 会把显示亲和性重置掉，所以每次 show 都要重设
  overlay.on('show', () => { if (!excludeFromCapture(overlay)) log('SetWindowDisplayAffinity failed'); });
  if (!excludeFromCapture(overlay)) log('SetWindowDisplayAffinity failed (pre-show)');
  overlay.showInactive();
  overlay.on('closed', () => { overlay = null; overlayReady = false; });
}

function viewSize() {
  if (workerInfo) return { W: workerInfo.W, H: workerInfo.H };
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor || 1;
  return { W: Math.round(d.bounds.width * sf), H: Math.round(d.bounds.height * sf) };
}

function absorb(list) {
  if (!translator) return;
  for (const b of list) {
    const known = zhOf(placement, b.text);
    const disk = translator.peek(b.text);
    const got = known !== undefined ? known : disk;
    if (got !== undefined && got !== b.text) remember(placement, b, got);
  }
}

function stamp(list) {
  const byId = new Map();
  for (const b of list) if (b.placeId) for (const id of b.ids || []) byId.set(id, b.placeId);
  for (const l of lines) {
    const p = byId.get(l.id);
    if (p) l.placeId = p;
  }
}

function onScreen(b, W, H) {
  return b && b.w > 0 && b.h > 0 && b.x < W && b.y < H && b.x + b.w > 0 && b.y + b.h > 0;
}

function paintBlocks() {
  const { W, H } = viewSize();
  // 已经有识别结果时只画这些行。离屏缓存不贴回来，避免滑动后旧译文叠在当前画面上。
  if (!blocks.length) return blocksInView(placement, W, H);
  return blocks.filter(b => onScreen(b, W, H));
}

// 滚出屏幕的行从追踪里拿掉，并让识别进程丢掉对应的笔画图。缓存里的译文还在。
function trackKeep() {
  const { W, H } = viewSize();
  const next = pruneTracked(lines, blocks, W, H, 280);
  lines = next.lines;
  blocks = next.blocks;
  trimCache(placement, W, H, 700);
  if (!next.dropped) return false;
  send(`keep ${lines.length ? lines.map(l => l.id).join(',') : '-'}`);
  return true;
}

function render() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    if (!overlay || !overlayReady || !translator) return;
    absorb(blocks);
    stamp(blocks);
    const sf = workerInfo ? workerInfo.sf : (screen.getPrimaryDisplay().scaleFactor || 1);
    // hits 含还没译完和翻译失败的段。提示只在指针落进这些矩形时出现。
    // 失败的不盖字。空白处没有矩形，也就没有提示。
    // 已经进缓存的译文优先用缓存，避免再走一次 translate。
    const pack = blocksForOverlay(paintBlocks(), {
      peek: t => {
        const z = zhOf(placement, t);
        return z !== undefined ? z : translator.peek(t);
      },
      isStale: b => stale.has(key(b)),
      keyOf: key,
      sf,
      errorOf: b => focusErr.get(b.text) || '',
    });
    // 更靠后的块盖住前面的（译文超出原框时）。
    pack.blocks.forEach((b, i) => { b.z = i + 1; });
    overlay.webContents.send('st-blocks', pack);
    updateStatus();
  }, 30);
}

// ---------- 工作进程 ----------

function startWorker() {
  worker = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WORKER], { windowsHide: true });
  const me = worker;
  worker.on('error', e => log('worker spawn error: ' + e.message));   // 没有 error 监听时 spawn 失败会冻住整个主进程
  worker.stderr.on('data', d => log('worker stderr: ' + String(d).slice(0, 500)));
  readline.createInterface({ input: worker.stdout }).on('line', l => { if (worker === me) onWorkerLine(l); });
  worker.on('exit', code => {
    if (worker !== me) return;
    worker = null;
    if (!on) return;
    log('worker exited ' + code);
    const now = Date.now();
    crashes = crashes.filter(t => now - t < 60000); crashes.push(now);
    if (crashes.length > 3) { fail('识别进程反复崩溃，已关闭（详见 toolbox.log）'); return; }
    setTimeout(() => { if (on && !worker) { resetState(); render(); startWorker(); } }, 1500);
  });
}

function send(cmd) { if (worker && worker.stdin.writable) worker.stdin.write(cmd + '\n'); }

function onWorkerLine(l) {
  let m;
  if (l.startsWith('{"t":"frame"')) {                  // 高频消息，手写解析省掉 JSON 开销没必要，直接 parse
    try { m = JSON.parse(l); } catch { return; }
    return onFrame(asArr(m.changed), asArr(m.moved), m.scroll || null);
  }
  try { m = JSON.parse(l); } catch { log('worker junk: ' + l.slice(0, 200)); return; }
  if (m.t === 'ready') {
    const d = screen.getPrimaryDisplay();
    workerInfo = { ...m, sf: m.W / d.bounds.width };
    log(`worker ready ${m.W}x${m.H} lang=${m.lang} sf=${workerInfo.sf}`);
    if (m.lang !== 'en-US') statusMsg = '未装英文识别包，识别准确率较低';
    render();
  } else if (m.t === 'ocr') onOcr(m);
  else if (m.t === 'err') log('worker err: ' + m.msg);
}

function onFrame(changed, moved, scroll) {
  if (!workerInfo) return;
  const { cols } = workerInfo;
  const now = Date.now();
  for (const t of changed) dirtyRows.add(Math.floor(t / cols));
  if (!firstDirtyAt) firstDirtyAt = now;
  lastFrameAt = now;
  // 内容滚动：worker 找到同一笔画像移了多少，译文跟着走，不藏起来等 OCR。
  const shifted = new Set();
  if (scroll && (scroll.dx || scroll.dy)) {
    const dx = +scroll.dx || 0, dy = +scroll.dy || 0;
    const sids = asArr(scroll.ids).map(n => +n).filter(n => n);
    if (applyLineScroll(lines, placement, dx, dy, sids)) {
      const idSet = new Set(sids);
      for (const id of sids) shifted.add(id);
      // 不在滚动途中重排全部行：行一多，重排会堵住主进程，整个软件卡住。
      shiftBlocks(blocks, dx, dy, idSet);
      absorb(blocks);
      stamp(blocks);
      for (const b of blocks) {
        if ((b.ids || []).some(id => shifted.has(id))) stale.delete(key(b));
      }
      trackKeep();
      render();
    }
  }
  // 字本身变了（改字、切窗口；worker 按笔画比，见 ocr-worker.ps1 StCap.Track）→ 先藏起来，
  // 免得译文错位挂在旧位置。滚动已经跟上的行不藏。
  // 以前按「段落盖住的格子一半以上变了」判：玻璃 / 半透明窗口身后一变，背景重绘、
  // 格子全变，字没动也全藏，再等整屏重认 + 重翻，满屏译文大半时间看不见。
  if (!moved.length) return;
  const ids = new Set(moved.map(n => +n));
  const mv = lines.filter(l => ids.has(l.id) && !shifted.has(l.id));
  for (const l of mv) l.moved = true;
  let hid = false;
  for (const b of blocks) {
    const k = key(b);
    if (stale.has(k)) continue;
    if (mv.some(l => overlapY(l, b) > l.h * 0.5 && overlapX(l, b) > l.w * 0.5)) { stale.add(k); hid = true; }
  }
  if (hid) render();
}




// 鼠标下那块只用来显示原文或失败提示，不因此提前翻译，也不把 OCR/翻译队列插到队头。
function cursorNeedsOcr(px, py, hit, hitKey) {
  if (hit && hitKey && stale.has(hitKey)) return true;   // 块在等重认
  if (hit) return false;
  if (!workerInfo) return false;
  const { tile } = workerInfo;
  if (tile) {
    const row = Math.floor(py / tile);
    if (dirtyRows.has(row)) return true;
  }
  if (ocrQueue.some(r => rangeCoversY(r, py))) return true;
  if (ocrBusy) {
    for (const req of reqRanges.values()) {
      if (rangeCoversY(req, py)) return true;
    }
  }
  if (!lines.length) return true;
  return false;
}

function sendFocus(view) {
  if (!overlay || !overlayReady || !workerInfo) return;
  const sf = workerInfo.sf || 1;
  if (!view || view.mode === 'none') {
    overlay.webContents.send('st-focus', { mode: 'none' });
    return;
  }
  if (view.mode === 'scanning') {
    overlay.webContents.send('st-focus', {
      mode: 'scanning',
      tip: view.tip,
      tipText: view.tipText,
      tipX: view.cursor.x / sf,
      tipY: view.cursor.y / sf,
      highlightToken: view.highlightToken,
    });
    return;
  }
  const r = view.rect;
  if (!r) {
    overlay.webContents.send('st-focus', { mode: 'none' });
    return;
  }
  overlay.webContents.send('st-focus', {
    mode: 'block',
    k: view.blockKey,
    tip: view.tip,
    tipText: view.tipText,
    display: view.display,
    highlightToken: view.highlightToken,
    text: view.text,
    zh: view.zh,
    x: r.x / sf, y: r.y / sf, w: r.w / sf, h: r.h / sf,
    lh: (view.lh || 16) / sf,
    pitch: (view.pitch || (view.lh || 16) * 1.3) / sf,
    mid0: (view.mid0 != null ? view.mid0 : r.y + r.h / 2) / sf,
    n: view.n || 1,
    bg: view.bg, fg: view.fg,
  });
}

function findSkippedLineAt(px, py, pad) {
  const p = pad == null ? 16 : pad;
  let best = null, bestD = Infinity;
  for (const l of lines) {
    if (!l || shouldTranslate(l.s)) continue;
    const b = { x: l.x, y: l.y, w: l.w, h: l.h };
    const inside = px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
    const d = inside ? 0 : distToRect(px, py, b);
    if (d <= p && d < bestD) { best = l; bestD = d; }
  }
  return best;
}

function applyCursorPriority() {
  if (!on || paused || !workerInfo || !translator) return;
  const d = screen.getPrimaryDisplay();
  const cur = screen.getCursorScreenPoint();
  const { x: px, y: py } = cursorToPhysical(cur, d.bounds, workerInfo.sf);

  const hit = blocks.length ? findBlockAt(blocks, px, py, 16) : null;
  const hitKey = hit ? key(hit) : null;
  const needsOcr = cursorNeedsOcr(px, py, hit, hitKey) || (!!hit && !!hitKey && stale.has(hitKey));
  let usable = hit && hitKey && !stale.has(hitKey) ? hit : null;
  let blockKey = usable ? hitKey : null;
  let untranslatable = false;
  let sameAsSource = false;
  let zh = usable ? translator.peek(usable.text) : undefined;
  let translateError = null;

  // shouldTranslate 跳过的标识符/网址：悬停也要提示翻译失败
  if (!usable) {
    const skipped = findSkippedLineAt(px, py, 16);
    if (skipped) {
      usable = {
        text: skipped.s, x: skipped.x, y: skipped.y, w: skipped.w, h: skipped.h,
        lh: skipped.h, pitch: skipped.h * 1.3, mid0: skipped.y + skipped.h / 2, n: 1,
        bg: skipped.bg, fg: skipped.fg,
      };
      blockKey = 'skip|' + key(usable);
      untranslatable = true;
      translateError = '无法翻译该标识符';
    }
  }

  if (usable && zh !== undefined) {
    if (zh === usable.text) {
      sameAsSource = true;
      translateError = '无法翻译该标识符';
      // 不把原文当译文盖上（render 本就会跳过），并记失败态
    } else {
      focusErr.delete(usable.text);
    }
  }
  if (!translateError && usable && focusErr.has(usable.text)) translateError = focusErr.get(usable.text);

  const now = Date.now();
  const result = stepFocus(focus, {
    now, px, py,
    hit: usable,
    blockKey,
    hasZh: zh !== undefined,
    zh: zh === undefined ? null : zh,
    needsOcr: untranslatable ? false : needsOcr,
    translateError,
    sameAsSource,
    untranslatable,
  });

  sendFocus(result.view);
}

function tick() {
  applyCursorPriority();
  // 兜底：画面已经稳了、没有待识别的内容，还挂着「待确认」标记的段落一律放出来，不能让译文一直藏着
  if (stale.size && workerInfo && !dirtyRows.size && !ocrBusy && !ocrQueue.length && Date.now() - lastFrameAt > 1500) {
    stale.clear(); render();
  }
  if (!workerInfo || !dirtyRows.size || ocrBusy || ocrQueue.length) return;
  const now = Date.now();
  if (now - lastFrameAt < SETTLE_MS && now - firstDirtyAt < MAX_WAIT_MS) return;
  const { tile, H } = workerInfo;
  const rows = [...dirtyRows].sort((a, b) => a - b);
  dirtyRows.clear(); firstDirtyAt = 0;
  // 连续的脏行并成一段，上下各多带一格，再扩到能完整罩住跨边界的旧行
  const ranges = [];
  for (const r of rows) {
    const last = ranges[ranges.length - 1];
    if (last && r <= last.r1 + 2) last.r1 = r; else ranges.push({ r0: r, r1: r });
  }
  const px = ranges.map(({ r0, r1 }) => {
    const y0 = Math.max(0, (r0 - 1) * tile), y1 = Math.min(H, (r1 + 2) * tile);
    return coverLines(y0, y1, lines, H);
  });
  // 扩完后可能互相重叠，再合并一次
  px.sort((a, b) => a.y0 - b.y0);
  const merged = [];
  for (const r of px) {
    const last = merged[merged.length - 1];
    if (last && r.y0 <= last.y1) last.y1 = Math.max(last.y1, r.y1); else merged.push({ ...r });
  }
  ocrQueue.push(...merged);
  applyCursorPriority();
  pumpOcr();
}

const inRange = (l, y0, y1) => { const cy = l.y + l.h / 2; return cy >= y0 && cy < y1; };
const asArr = v => v == null ? [] : Array.isArray(v) ? v : [v];   // PowerShell 单元素数组可能被序列化成标量/对象

function pumpOcr() {
  if (ocrBusy || !ocrQueue.length) return;
  const r = ocrQueue.shift();
  const id = reqSeq++;
  // 横条里已有的行把框一起带过去，worker 用识别的同一帧算它们的像素指纹，回来比对哪些行一点没变
  const olds = lines.filter(l => inRange(l, r.y0, r.y1));
  reqRanges.set(id, { ...r, olds });
  ocrBusy = true;
  const boxes = olds.length ? olds.map(l => l.id).join(',') : '-';
  send(`ocr ${id} ${r.y0} ${r.y1} ${boxes}`);
}

const overlapY = (a, b) => Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
const overlapX = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
const near = (a, b) => Math.abs(a.x - b.x) <= 4 && Math.abs(a.y - b.y) <= 4 && Math.abs(a.w - b.w) <= 6 && Math.abs(a.h - b.h) <= 4;

// 只换掉真变了的行。一行字的笔画没变（worker 回传 same[i]，背景重绘不算变）就原样保留上次的识别结果——
// 同一块字每次 OCR 结果都会有点出入（框差 1~2px、逗号认成句号），以前整条横条全量替换，
// 旁边一个时钟/光标/悬停高亮就把一整排译文换一遍（重排、重翻、淡入），看着一直在抖。
function mergeLines(olds, same, fresh) {
  const kept = [], gone = [];
  olds.forEach((l, i) => (same[i] === true && !l.moved ? kept : gone).push(l));
  const out = kept.slice();
  for (const n of fresh) {
    const hits = kept.filter(k => overlapY(k, n) > Math.min(k.h, n.h) * 0.5 && overlapX(k, n) > 0);
    if (hits.length) {
      // 新行只是把没变的旧行又认了一遍 → 丢掉新的；新行明显更宽（同一行后面接上了新字）→ 换成新的
      const em = Math.max(...hits.map(k => k.h));
      const lo = Math.min(...hits.map(k => k.x)), hi = Math.max(...hits.map(k => k.x + k.w));
      if (n.x >= lo - em && n.x + n.w <= hi + em) continue;
      for (const k of hits) out.splice(out.indexOf(k), 1);
    }
    // 认出来的字一样、框只差几 px：沿用旧框，译文位置不跳，只更新颜色（id 用新的，worker 按新框盯）
    const sm = gone.find(o => o.s === n.s && near(o, n));
    out.push(sm ? { ...n, x: sm.x, y: sm.y, w: sm.w, h: sm.h, ws: sm.ws, placeId: sm.placeId, follows: sm.follows } : n);
  }
  return out;
}

function onOcr(m) {
  ocrBusy = false;
  const req = reqRanges.get(m.req);
  reqRanges.delete(m.req);
  const { y0, y1 } = m;
  const olds = req ? req.olds : [];
  const fresh = asArr(m.lines).filter(l => inRange(l, y0, y1));
  const merged = mergeLines(olds, asArr(m.olds), fresh);
  const oldSet = new Set(olds);
  lines = lines.filter(l => !oldSet.has(l)).concat(merged);
  const view = viewSize();
  const kept = pruneTracked(lines, [], view.W, view.H, 280);
  lines = kept.lines;
  blocks = groupLines(lines);
  absorb(blocks);
  stamp(blocks);
  trimCache(placement, view.W, view.H, 700);
  send(`keep ${lines.length ? lines.map(l => l.id).join(',') : '-'}`);   // worker 只盯还在屏幕上的行
  // 重新识别过的区域，旧的「待确认」标记作废
  const alive = new Set(blocks.map(key));
  for (const k of [...stale]) {
    const y = +k.split('|').pop();
    if (!alive.has(k) || (y >= y0 && y < y1)) { stale.delete(k); continue; }
  }
  // 多行段落只有下半截在这次识别范围里时，key 里的 y（段首）落在范围外，标记永远摘不掉 → 译文一闪就再也不出现
  for (const b of blocks) if (b.y < y1 && b.y + b.h > y0) stale.delete(key(b));
  const texts = new Set(blocks.map(b => b.text));
  translator.dropQueued(texts);
  for (const b of blocks) {
    if (!needsTranslate(placement, b.text, t => translator.peek(t))) continue;
    translator.translate(b.text).then(render, () => {});
  }
  applyCursorPriority();
  render();
  pumpOcr();
}

// ---------- 按住 Ctrl 看原文 ----------

function pollHold() {
  const u = u32();
  if (!u.GetAsyncKeyState || !overlay || !overlayReady) return;
  const down = (u.GetAsyncKeyState(VK_CONTROL) & 0x8000) !== 0;
  if (down !== held) { held = down; overlay.webContents.send('st-hold', held); }
}

// ---------- 状态 ----------

function updateStatus() {
  if (!ctx) return;
  let s;
  if (!on) s = '';
  else if (paused) s = '已暂停 · 点右边开关恢复翻译';
  else {
    const shown = blocks.filter(b => translator.peek(b.text) !== undefined).length;
    const waiting = blocks.length - shown;
    s = `${blocks.length} 段英文` + (waiting ? ` · 翻译中 ${waiting}` : '') + ' · 按住 Ctrl 看原文';
    if (statusMsg) s = statusMsg + ' · ' + s;
  }
  if (s !== lastStatus) { lastStatus = s; ctx.setStatus(s); if (panel) panel.setState({ paused, text: s.replace(' · 按住 Ctrl 看原文', '') }); }
}

function fail(msg) {
  log('fail: ' + msg);
  stop();
  lastStatus = msg; ctx.setStatus(msg);
  ctx.notifyState(false);
}

function resetState() {
  // 不清 placement。显示器变化和识别进程重启会走到这里，已译缓存要留着。
  lines = []; blocks = []; stale.clear(); dirtyRows.clear();
  lastFrameAt = 0; firstDirtyAt = 0; ocrQueue = []; ocrBusy = false; reqRanges.clear();
  workerInfo = null;
  resetFocusTracker(focus);
  focusErr.clear();
}

function onDisplayChange() {
  if (!on) return;
  // 分辨率/缩放变了：浮层尺寸、工作进程的截屏尺寸都得重来
  log('display changed, restarting');
  teardown(); if (!paused) boot();
}

// ---------- 对外接口 ----------

// 起 / 停识别和浮层（小部件的开关用；start / stop 是在它们外面再管显示器监听和小部件）
function boot() {
  resetState();
  crashes = [];
  createOverlay();
  if (panel) panel.keepTop();
  startWorker();
  tickTimer = setInterval(tick, 80);
  holdTimer = setInterval(pollHold, 40);
}

function start() {
  if (on) return;
  on = true;
  paused = false;
  statusMsg = null;
  if (!translator) {
    translator = new Translator({
      cacheFile: path.join(ctx.userData, 'translate-cache.json'),
      log,
      onStatus: s => { statusMsg = s; updateStatus(); },
    });
  }
  boot();
  screen.on('display-metrics-changed', onDisplayChange);
  screen.on('display-added', onDisplayChange);
  screen.on('display-removed', onDisplayChange);
  ctx.setStatus(lastStatus = '正在识别屏幕…');
  try {
    panel = openPanel({ userData: ctx.userData, log, exclude: excludeFromCapture, onToggle: togglePause, onQuit: quitFromPanel });
    panel.setState({ paused: false, text: lastStatus });
    panel.show();
  } catch (e) { log('小部件起不来：' + e.message); panel = null; }
  log('started');
}

// 小部件上的开关：对当前屏幕关闭 / 开启翻译
function togglePause() {
  if (!on) return;
  paused = !paused;
  if (paused) teardown(); else boot();
  lastStatus = null;   // 强制刷新状态文字和小部件
  if (paused) { ctx.setStatus(lastStatus = '已暂停 · 点右边开关恢复翻译'); if (panel) panel.setState({ paused, text: lastStatus }); }
  else { ctx.setStatus(lastStatus = '正在识别屏幕…'); if (panel) panel.setState({ paused, text: lastStatus }); }
  log(paused ? 'paused' : 'resumed');
}

// 小部件上的 ✕：退出屏幕翻译（和关掉卡片一样：停掉、弹关闭提示、让卡片 / 托盘跟着关）
function quitFromPanel() {
  const was = on;
  stop();
  if (was) notice('屏幕翻译已关闭', 'off');
  if (ctx) ctx.notifyState(false);
}

function stop() {
  if (!on) return;
  on = false;
  paused = false;
  clearPlacement(placement);
  screen.removeListener('display-metrics-changed', onDisplayChange);
  screen.removeListener('display-added', onDisplayChange);
  screen.removeListener('display-removed', onDisplayChange);
  if (panel) { panel.destroy(); panel = null; }
  teardown();
  lastStatus = ''; if (ctx) ctx.setStatus('');
  log('stopped');
}

function teardown() {
  clearInterval(tickTimer); clearInterval(holdTimer); tickTimer = holdTimer = null;
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  const w = worker; worker = null;
  if (w) {
    try { w.stdin.write('quit\n'); } catch {}
    setTimeout(() => { try { if (w.exitCode === null) w.kill(); } catch {} }, 1000);
  }
  if (overlay) { overlay.destroy(); overlay = null; }
  resetState();
  held = false;
  if (translator) translator.flushCacheNow();
}

// 用户按快捷键 / 托盘 / 卡片开关时弹胶囊提示（显示器变化时内部的 stop+start 不弹）。
// 提示窗排除出截图，免得 OCR 把它当成屏幕内容去识别。
function notice(text, icon) {
  showNotice({ text, icon, onShow: w => excludeFromCapture(w) });
}

module.exports = {
  id: 'screen-translate',
  name: '屏幕翻译',
  desc: '把屏幕上的英文实时盖成中文',
  icon: '🌐',
  hotkey: 'Alt+E',
  instant: true,   // 点卡片照样直接开 / 关，Alt+E 同样是开 / 关
  init(c) { ctx = c; },
  start() {
    const was = on;
    start();
    if (!was && on) notice('屏幕翻译已开启 · 按住 Ctrl 看原文', 'ok');
  },
  stop() {
    const was = on;
    stop();
    if (was) notice('屏幕翻译已关闭', 'off');
  },
  isOn() { return on; },
  dispose() { stop(); },
};
