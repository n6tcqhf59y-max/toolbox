// Alt+E 鼠标对准反馈：纯状态机，无 Electron 依赖，方便单测。
// 模式：none / scanning（待 OCR）/ block（已有段落）。
// 揭示：source → fading → done；已 done 的块再划过只高亮，不重播原文→译文。

const MODE = { NONE: 'none', SCANNING: 'scanning', BLOCK: 'block' };
const REVEAL = { IDLE: 'idle', SOURCE: 'source', FADING: 'fading', DONE: 'done' };

const DEFAULT_SOURCE_HOLD_MS = 280;
const DEFAULT_FADE_MS = 280;

function createFocusTracker(opts) {
  return {
    mode: MODE.NONE,
    blockKey: null,
    reveal: REVEAL.IDLE,
    revealAt: 0,
    highlightToken: 0, // 对准目标变了才 +1，overlay 用它决定要不要重开描边脉冲
    contentToken: 0,   // 原文/译文揭示阶段变了才 +1，避免 tick 重开淡入
    cursor: { x: 0, y: 0 },
    rect: null,        // 物理像素 {x,y,w,h}
    text: null,
    zh: null,
    sourceHoldMs: (opts && opts.sourceHoldMs) || DEFAULT_SOURCE_HOLD_MS,
    fadeMs: (opts && opts.fadeMs) || DEFAULT_FADE_MS,
    revealed: new Set(),
  };
}

function resetFocusTracker(t) {
  t.mode = MODE.NONE;
  t.blockKey = null;
  t.reveal = REVEAL.IDLE;
  t.revealAt = 0;
  t.cursor = { x: 0, y: 0 };
  t.rect = null;
  t.text = null;
  t.zh = null;
  t.revealed.clear();
  // tokens 不归零也可以；归零更干净
  t.highlightToken = 0;
  t.contentToken = 0;
  return t;
}

function rectOf(hit) {
  if (!hit) return null;
  return { x: hit.x, y: hit.y, w: hit.w, h: hit.h };
}

/**
 * snap:
 *  now, px, py,
 *  hit: 段落块 | null（含 text,x,y,w,h,lh,pitch,mid0,n,bg,fg）
 *  blockKey: string | null
 *  hasZh: boolean
 *  zh: string | null
 *  needsOcr: boolean  // 光标处还没有可用块 / 块在 stale，需要识别提示
 */
function stepFocus(t, snap) {
  const out = {
    restartHighlight: false,
    restartContent: false,
    enqueueTranslate: false,
  };
  t.cursor = { x: snap.px, y: snap.py };

  // —— 无命中块 ——
  if (!snap.hit || !snap.blockKey) {
    if (snap.needsOcr) {
      if (t.mode !== MODE.SCANNING) {
        t.mode = MODE.SCANNING;
        t.blockKey = null;
        t.reveal = REVEAL.IDLE;
        t.rect = null;
        t.text = null;
        t.zh = null;
        t.highlightToken++;
        out.restartHighlight = true;
      }
    } else if (t.mode !== MODE.NONE) {
      t.mode = MODE.NONE;
      t.blockKey = null;
      t.reveal = REVEAL.IDLE;
      t.rect = null;
      t.text = null;
      t.zh = null;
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
    t.mode = MODE.BLOCK;
    t.blockKey = key;
    t.highlightToken++;
    out.restartHighlight = true;

    if (t.revealed.has(key)) {
      // 已译出再划过：只高亮
      t.reveal = REVEAL.DONE;
      if (snap.hasZh) t.zh = snap.zh;
    } else {
      t.reveal = REVEAL.SOURCE;
      t.revealAt = snap.now;
      t.contentToken++;
      out.restartContent = true;
      if (!snap.hasZh) out.enqueueTranslate = true;
      else t.zh = snap.zh;
    }
    return { ...out, view: focusView(t, snap.hit) };
  }

  // 同一块：推进揭示，绝不因 tick 重开 highlight/content
  if (t.reveal === REVEAL.SOURCE) {
    if (!snap.hasZh) {
      out.enqueueTranslate = true;
    } else if (snap.now - t.revealAt >= t.sourceHoldMs) {
      t.zh = snap.zh;
      t.reveal = REVEAL.FADING;
      t.revealAt = snap.now;
      t.contentToken++;
      out.restartContent = true; // 仅这一次交叉淡化
    }
  } else if (t.reveal === REVEAL.FADING) {
    if (snap.now - t.revealAt >= t.fadeMs) {
      t.reveal = REVEAL.DONE;
      t.revealed.add(key);
      // DONE 不 bump token，overlay 保持最终态
    }
  } else if (t.reveal === REVEAL.DONE) {
    if (snap.hasZh) t.zh = snap.zh;
  }

  return { ...out, view: focusView(t, snap.hit) };
}

function focusView(t, hit) {
  return {
    mode: t.mode,
    blockKey: t.blockKey,
    reveal: t.reveal,
    highlightToken: t.highlightToken,
    contentToken: t.contentToken,
    cursor: { ...t.cursor },
    rect: t.rect ? { ...t.rect } : null,
    text: t.text,
    zh: t.zh,
    // 供 overlay 排版用的额外字段（命中时带上）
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
  REVEAL,
  DEFAULT_SOURCE_HOLD_MS,
  DEFAULT_FADE_MS,
  createFocusTracker,
  resetFocusTracker,
  stepFocus,
  focusView,
};
