// Alt+E 鼠标对准反馈：纯状态机，无 Electron 依赖。
//
// - 已译好的块（含缓存 / 本会话已成功并移开过）：悬停立刻显示原文，移开回译文；无状态提示。
// - 未译好的块：跑马灯 + 提示（正在识别 / 翻译中 / 翻译成功 / 翻译失败）；成功后移开记入 settled，
//   之后再滑入按「已译」处理。
// - highlightToken 只在对准目标变化时 +1，避免 80ms tick 重开跑马灯。

const MODE = { NONE: 'none', SCANNING: 'scanning', BLOCK: 'block' };
const TIP = {
  NONE: null,
  OCR: 'ocr',
  TRANSLATING: 'translating',
  SUCCESS: 'success',
  FAILED: 'failed',
};
const DISPLAY = { NONE: 'none', SOURCE: 'source' };

function tipLabel(tip, err) {
  if (tip === TIP.OCR) return '正在识别';
  if (tip === TIP.TRANSLATING) return '翻译中';
  if (tip === TIP.SUCCESS) return '翻译成功';
  if (tip === TIP.FAILED) return err ? ('翻译失败：' + String(err).slice(0, 40)) : '翻译失败';
  return '';
}

function createFocusTracker() {
  return {
    mode: MODE.NONE,
    blockKey: null,
    tip: TIP.NONE,
    display: DISPLAY.NONE,
    highlightToken: 0,
    cursor: { x: 0, y: 0 },
    rect: null,
    text: null,
    zh: null,
    error: null,
    settled: new Set(), // 已成功译过（含移开后、或进入时已有缓存）
  };
}

function resetFocusTracker(t) {
  t.mode = MODE.NONE;
  t.blockKey = null;
  t.tip = TIP.NONE;
  t.display = DISPLAY.NONE;
  t.cursor = { x: 0, y: 0 };
  t.rect = null;
  t.text = null;
  t.zh = null;
  t.error = null;
  t.settled.clear();
  t.highlightToken = 0;
  return t;
}

function rectOf(hit) {
  if (!hit) return null;
  return { x: hit.x, y: hit.y, w: hit.w, h: hit.h };
}

function leaveCurrent(t) {
  // 悬停期间已成功：移开后记入 settled，之后只切原文/译文
  if (t.mode === MODE.BLOCK && t.blockKey && t.tip === TIP.SUCCESS) {
    t.settled.add(t.blockKey);
  }
  t.blockKey = null;
  t.tip = TIP.NONE;
  t.display = DISPLAY.NONE;
  t.rect = null;
  t.text = null;
  t.zh = null;
  t.error = null;
}

/**
 * snap:
 *  now, px, py,
 *  hit, blockKey,
 *  hasZh, zh,
 *  needsOcr,
 *  translateError: string|null  // 该文本最近一次真实失败信息
 */
function stepFocus(t, snap) {
  const out = { restartHighlight: false, enqueueTranslate: false };
  t.cursor = { x: snap.px, y: snap.py };

  // —— 无可用块 ——
  if (!snap.hit || !snap.blockKey) {
    const wasBlock = t.mode === MODE.BLOCK;
    if (wasBlock) leaveCurrent(t);

    if (snap.needsOcr) {
      if (t.mode !== MODE.SCANNING) {
        t.mode = MODE.SCANNING;
        t.tip = TIP.OCR;
        t.highlightToken++;
        out.restartHighlight = true;
      } else {
        t.tip = TIP.OCR;
      }
    } else {
      t.mode = MODE.NONE;
      t.tip = TIP.NONE;
    }
    return { ...out, view: focusView(t) };
  }

  // —— 命中段落 ——
  const key = snap.blockKey;
  const same = t.mode === MODE.BLOCK && t.blockKey === key;
  t.rect = rectOf(snap.hit);
  t.text = snap.hit.text;
  if (snap.hasZh) t.zh = snap.zh;

  if (!same) {
    if (t.mode === MODE.BLOCK) leaveCurrent(t);
    t.mode = MODE.BLOCK;
    t.blockKey = key;
    t.highlightToken++;
    out.restartHighlight = true;
    enterBlock(t, snap, key, out);
    return { ...out, view: focusView(t, snap.hit) };
  }

  // 同一块：推进提示，不 bump highlightToken
  advanceBlock(t, snap, key, out);
  return { ...out, view: focusView(t, snap.hit) };
}

function enterBlock(t, snap, key, out) {
  t.error = null;
  // 已有译文（缓存或别处已译完）→ 已译路径：只切原文，无提示
  if (snap.hasZh || t.settled.has(key)) {
    t.settled.add(key);
    t.tip = TIP.NONE;
    t.display = DISPLAY.SOURCE;
    t.error = null;
    return;
  }
  t.display = DISPLAY.NONE;
  if (snap.needsOcr) {
    t.tip = TIP.OCR;
    return;
  }
  if (snap.translateError) {
    t.tip = TIP.FAILED;
    t.error = snap.translateError;
    return;
  }
  t.tip = TIP.TRANSLATING;
  out.enqueueTranslate = true;
}

function advanceBlock(t, snap, key, out) {
  // 已译路径
  if (t.settled.has(key) || (snap.hasZh && t.tip === TIP.NONE && t.display === DISPLAY.SOURCE)) {
    t.settled.add(key);
    t.tip = TIP.NONE;
    t.display = DISPLAY.SOURCE;
    if (snap.hasZh) t.zh = snap.zh;
    return;
  }

  // 未译管线
  t.display = DISPLAY.NONE;
  if (snap.needsOcr) {
    t.tip = TIP.OCR;
    t.error = null;
    return;
  }
  if (snap.translateError) {
    t.tip = TIP.FAILED;
    t.error = snap.translateError;
    return;
  }
  if (snap.hasZh) {
    t.zh = snap.zh;
    t.tip = TIP.SUCCESS;
    t.error = null;
    // 仍悬停、尚未 settled：藏普通译文层，继续看原文 +「翻译成功」；移开后再露出中文
    t.display = DISPLAY.SOURCE;
    return;
  }
  t.tip = TIP.TRANSLATING;
  t.error = null;
  out.enqueueTranslate = true;
}

function focusView(t, hit) {
  return {
    mode: t.mode,
    blockKey: t.blockKey,
    tip: t.tip,
    tipText: tipLabel(t.tip, t.error),
    display: t.display,
    highlightToken: t.highlightToken,
    cursor: { ...t.cursor },
    rect: t.rect ? { ...t.rect } : null,
    text: t.text,
    zh: t.zh,
    error: t.error,
    lh: hit && hit.lh,
    pitch: hit && hit.pitch,
    mid0: hit && hit.mid0,
    n: hit && hit.n,
    bg: hit && hit.bg,
    fg: hit && hit.fg,
  };
}

module.exports = {
  MODE,
  TIP,
  DISPLAY,
  tipLabel,
  createFocusTracker,
  resetFocusTracker,
  stepFocus,
  focusView,
};
