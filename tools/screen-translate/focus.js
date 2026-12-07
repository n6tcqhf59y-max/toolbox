// Alt+E 鼠标对准反馈：纯状态机，无 Electron 依赖。
//
// - 已译好的块（settled / 进入时已有有效译文）：悬停立刻原文，移开回译文；无状态提示。
// - 未译好的块：提示（正在识别 / 翻译中 / 翻译成功 / 翻译失败）在光标停在这块上时保持；
//   译出有效中文后立刻显示中文（不再藏译文）；失败则提示翻译失败，离开后不盖中文。
// - highlightToken 只在对准目标变化时 +1。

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

function rectsNear(a, b, pad) {
  if (!a || !b) return false;
  const p = pad == null ? 24 : pad;
  const ax2 = a.x + a.w, ay2 = a.y + a.h;
  const bx2 = b.x + b.w, by2 = b.y + b.h;
  return !(ax2 < b.x - p || bx2 < a.x - p || ay2 < b.y - p || by2 < a.y - p);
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
    settled: new Set(),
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

function isSameTarget(t, snap) {
  if (t.mode !== MODE.BLOCK || !t.blockKey || !snap.blockKey) return false;
  if (t.blockKey === snap.blockKey) return true;
  // OCR 框微抖导致 key(x|y) 变了：同文案且矩形仍挨着 → 视为同一块，避免 tip 被清掉
  if (t.text && snap.hit && t.text === snap.hit.text && rectsNear(t.rect, rectOf(snap.hit))) return true;
  return false;
}

/**
 * snap:
 *  now, px, py, hit, blockKey,
 *  hasZh, zh,
 *  needsOcr,
 *  translateError,
 *  sameAsSource,   // 译文与原文相同（标识符等）→ 失败
 *  untranslatable, // shouldTranslate 为 false 的词 → 失败
 */
function stepFocus(t, snap) {
  const out = { restartHighlight: false, enqueueTranslate: false };
  t.cursor = { x: snap.px, y: snap.py };

  if (!snap.hit || !snap.blockKey) {
    const wasBlock = t.mode === MODE.BLOCK;
    // 粘滞：短时丢命中但不需要 OCR 时，若光标仍在旧框附近则保持
    if (wasBlock && t.rect && !snap.needsOcr) {
      const d = Math.hypot(
        Math.max(t.rect.x - snap.px, 0, snap.px - (t.rect.x + t.rect.w)),
        Math.max(t.rect.y - snap.py, 0, snap.py - (t.rect.y + t.rect.h)),
      );
      if (d <= 20) {
        return { ...out, view: focusView(t) };
      }
    }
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

  const key = snap.blockKey;
  const same = isSameTarget(t, snap);
  t.rect = rectOf(snap.hit);
  t.text = snap.hit.text;
  if (snap.hasZh) t.zh = snap.zh;
  // 统一成当前 key（OCR 微抖后）
  if (same && t.blockKey !== key) t.blockKey = key;

  if (!same) {
    if (t.mode === MODE.BLOCK) leaveCurrent(t);
    t.mode = MODE.BLOCK;
    t.blockKey = key;
    t.highlightToken++;
    out.restartHighlight = true;
    enterBlock(t, snap, key, out);
    return { ...out, view: focusView(t, snap.hit) };
  }

  advanceBlock(t, snap, key, out);
  return { ...out, view: focusView(t, snap.hit) };
}

function enterBlock(t, snap, key, out) {
  t.error = null;
  if (snap.untranslatable || snap.sameAsSource) {
    t.tip = TIP.FAILED;
    t.display = DISPLAY.NONE;
    t.error = snap.translateError || '无法翻译该标识符';
    return;
  }
  // 已有有效译文 → 已译路径
  if ((snap.hasZh && !snap.sameAsSource) || t.settled.has(key)) {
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
  if (snap.untranslatable || snap.sameAsSource) {
    t.tip = TIP.FAILED;
    t.display = DISPLAY.NONE;
    t.error = snap.translateError || t.error || '无法翻译该标识符';
    return;
  }

  // 已译路径（settled 或悬停看原文中）
  if (t.settled.has(key) || (snap.hasZh && t.tip === TIP.NONE && t.display === DISPLAY.SOURCE)) {
    t.settled.add(key);
    t.tip = TIP.NONE;
    t.display = DISPLAY.SOURCE;
    if (snap.hasZh) t.zh = snap.zh;
    return;
  }

  // 未译管线：提示必须保持，直到状态推进
  if (snap.needsOcr) {
    t.tip = TIP.OCR;
    t.display = DISPLAY.NONE;
    t.error = null;
    return;
  }
  if (snap.translateError) {
    t.tip = TIP.FAILED;
    t.display = DISPLAY.NONE;
    t.error = snap.translateError;
    return;
  }
  if (snap.hasZh) {
    t.zh = snap.zh;
    t.tip = TIP.SUCCESS;
    t.error = null;
    // 立刻露出中文（普通译文层），不再藏
    t.display = DISPLAY.NONE;
    return;
  }
  // 仍在翻：保持「翻译中」，不要清掉
  t.tip = TIP.TRANSLATING;
  t.display = DISPLAY.NONE;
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
  rectsNear,
  createFocusTracker,
  resetFocusTracker,
  stepFocus,
  focusView,
};
