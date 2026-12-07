// overlay 排版策略（纯函数，供单测；实现须与 overlay.html 的 layout 一致）
const { displayFontSize } = require('./layout');

function isOneLine(n) {
  return (n || 1) <= 1;
}

function whiteSpaceFor(n) {
  return isOneLine(n) ? 'nowrap' : 'normal';
}

function stackZIndex(indexFromBack) {
  // indexFromBack: 0-based order in render list；越靠后越高
  return (indexFromBack | 0) + 1;
}

function fontSizeFor(em) {
  return displayFontSize(em);
}


/** highlightToken 变化才重开弹出动画，避免 80ms tick 反复弹 */
function shouldRestartPop(prevToken, nextToken) {
  return prevToken !== nextToken;
}

module.exports = { isOneLine, whiteSpaceFor, stackZIndex, fontSizeFor, shouldRestartPop };
