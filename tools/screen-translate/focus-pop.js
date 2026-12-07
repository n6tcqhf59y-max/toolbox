// 对准弹出：同一 highlightToken 的后续 tick 不得摘掉/重开 pop-run，
// 让 animation-fill: forwards 停在放大、抬起、带阴影的状态。
// 可在 Node 单测，也可在 overlay 里用 <script src> 加载（UMD）。

(function (root, factory) {
  const exp = factory();
  if (typeof module === 'object' && module.exports) module.exports = exp;
  else root.FocusPop = exp;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  function clearPop(els) {
    if (!els) return;
    for (const el of els) {
      if (el && el.classList) el.classList.remove('pop', 'pop-run');
    }
  }

  function runPop(el, restart) {
    if (!el || !el.classList) return;
    el.classList.add('pop');
    if (restart) {
      el.classList.remove('pop-run');
      void el.offsetWidth; // 强制重绘，真正重开 animation
      el.classList.add('pop-run');
    } else if (!el.classList.contains('pop-run')) {
      el.classList.add('pop-run');
    }
  }

  function createFocusPopState() {
    return { lastToken: -1 };
  }

  /**
   * mode: none / scanning / block
   * 离开、换块（token 变）、scanning、none 时才 clearPop。
   * 同 token 的后续 tick：不摘 pop / pop-run；已在 pop-run 则不再 add。
   */
  function applyFocusPop(state, ev) {
    const st = state || { lastToken: -1 };
    const mode = ev && ev.mode;
    const all = (ev && ev.allEls) || [];
    if (!mode || mode === 'none' || mode === 'scanning') {
      clearPop(all);
      st.lastToken = -1;
      return { lastToken: -1, restart: false, cleared: true, kept: false };
    }
    const token = ev.token;
    const target = ev.target;
    const restart = st.lastToken !== token;
    if (restart) {
      clearPop(all);
      if (target) runPop(target, true);
      st.lastToken = token;
      return { lastToken: token, restart: true, cleared: true, kept: false };
    }
    if (target) runPop(target, false);
    return { lastToken: st.lastToken, restart: false, cleared: false, kept: true };
  }

  return { clearPop, runPop, applyFocusPop, createFocusPopState };
});
