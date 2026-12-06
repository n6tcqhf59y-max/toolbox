// 必应翻译网页版接口（跟随 /translator 跳转后的最终 origin，再请求 ttranslatev3）。
//
// 为什么不是 Edge 的 api-edge.cognitive.microsofttranslator.com：它的免费鉴权入口
// edge.microsoft.com/translate/auth 在 2026-09 实测已返回 404，拿不到 token。
// 必应网页版的做法：先 GET /translator 页面，从里面抠出 IG / IID / key / token（token 有效 1 小时），
// 再 POST ttranslatev3。多条文本用 \n 连成一次请求，返回也按 \n 对齐——实测对齐可靠，
// 对不上时退回逐条翻。
// cn.bing.com/translator 会跳到 www.bing.com（偶发 www.www.bing.com）；鉴权可从跳转后页面取得，
// 但翻译 POST 必须打到同一最终 origin，不能写死 cn 站。

const fs = require('fs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 Edg/128.0';
const DEFAULT_HOST = 'https://www.bing.com';
const MAX_CHARS = 900;       // 网页版单次上限 1000 字符，留点余量
const MAX_INFLIGHT = 3;
const CACHE_MAX = 4000;

function pageOrigin(url, fallback) {
  try {
    const u = new URL(url);
    // 偶发 302 到 www.www.bing.com，收成 www.bing.com
    u.hostname = u.hostname.replace(/^(www\.){2,}/i, 'www.');
    return u.origin;
  } catch {
    return fallback || DEFAULT_HOST;
  }
}

class Translator {
  // to：目标语言（必应代码），默认简体中文；选字翻译里打中文时会用 'en'
  // from：源语言，默认自动检测。实时字幕翻中英混杂句时用 'en'——自动检测会把它判成中文、原样返回
  constructor({ cacheFile, log, onStatus, to, from }) {
    this.cacheFile = cacheFile;
    this.to = to || 'zh-Hans';
    this.from = from || 'auto-detect';
    this.log = log || (() => {});
    this.onStatus = onStatus || (() => {});
    this.cache = new Map();
    this.pending = new Map();     // text -> [resolve...]
    this.queue = [];              // 待翻文本，按入队顺序
    this.inflight = 0;
    this.auth = null;             // {IG, IID, key, token, cookie, at, origin}
    this.origin = null;
    this.authing = null;
    this.backoffUntil = 0;
    this.flushTimer = null;
    this.saveTimer = null;
    this.seq = 1;
    this.loadCache();
  }

  loadCache() {
    try {
      const obj = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      for (const [k, v] of obj) this.cache.set(k, v);
    } catch {}
  }
  saveCacheSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      let arr = [...this.cache];
      if (arr.length > CACHE_MAX) {
        arr = arr.slice(arr.length - CACHE_MAX);
        this.cache = new Map(arr);
      }
      try { fs.writeFileSync(this.cacheFile, JSON.stringify(arr)); } catch (e) { this.log('cache save failed: ' + e.message); }
    }, 5000);
  }
  flushCacheNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    try { fs.writeFileSync(this.cacheFile, JSON.stringify([...this.cache])); } catch {}
  }

  peek(text) { return this.cache.get(text); }

  // 返回 Promise<string>；同一文本并发请求只翻一次。
  // opts.priority：插到队头（屏幕翻译鼠标下那块）；其他入口不传，行为与原来一致。
  translate(text, opts) {
    const priority = !!(opts && opts.priority);
    const hit = this.cache.get(text);
    if (hit !== undefined) {
      // Map 按插入序淘汰，命中就挪到末尾 = 简易 LRU
      this.cache.delete(text); this.cache.set(text, hit);
      return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const waiters = this.pending.get(text);
      if (waiters) {
        waiters.push({ resolve, reject });
        if (priority) this.prioritize(text);
        return;
      }
      this.pending.set(text, [{ resolve, reject }]);
      if (priority) this.queue.unshift(text); else this.queue.push(text);
      this.scheduleFlush(40);
    });
  }

  // 把已在队列里的文本挪到队头；不在队列则无操作（已在飞/已缓存由调用方处理）
  prioritize(text) {
    const i = this.queue.indexOf(text);
    if (i > 0) { this.queue.splice(i, 1); this.queue.unshift(text); }
    else if (i < 0 && this.pending.has(text)) {
      // 已 pending 但不在 queue（理论上不应发生）；补进队头
      this.queue.unshift(text);
    }
  }

  // 屏幕内容换了，还没轮到的旧文本就不必翻了
  dropQueued(keep) {
    const drop = this.queue.filter(t => !keep.has(t));
    this.queue = this.queue.filter(t => keep.has(t));
    for (const t of drop) {
      const ws = this.pending.get(t); this.pending.delete(t);
      if (ws) for (const w of ws) w.reject(new Error('dropped'));
    }
  }

  scheduleFlush(ms) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.pump(); }, ms);
  }

  pump() {
    const wait = this.backoffUntil - Date.now();
    if (wait > 0) { this.scheduleFlush(wait); return; }
    while (this.inflight < MAX_INFLIGHT && this.queue.length) {
      const batch = [];
      let n = 0;
      while (this.queue.length && (batch.length === 0 || n + this.queue[0].length + 2 <= MAX_CHARS)) {
        const t = this.queue.shift();
        batch.push(t); n += t.length + 1;
      }
      this.inflight++;
      this.runBatch(batch).finally(() => { this.inflight--; if (this.queue.length) this.scheduleFlush(0); });
    }
  }

  settle(text, zh) {
    this.cache.set(text, zh);
    this.saveCacheSoon();
    const ws = this.pending.get(text); this.pending.delete(text);
    if (ws) for (const w of ws) w.resolve(zh);
  }
  fail(text, err) {
    const ws = this.pending.get(text); this.pending.delete(text);
    if (ws) for (const w of ws) w.reject(err);
  }

  // 多条之间用空行（\n\n）分隔：单个 \n 时必应会把不带句号的相邻行当成同一句合并
  // （实测 18 条回 17 条），空行被当成段落边界，18 条回 18 条。
  async translateBatch(batch) {
    // 超长段落截断只影响送出去的文本，缓存键仍用原文
    const out = await this.request(batch.map(t => t.slice(0, MAX_CHARS)).join('\n\n'));
    const parts = out.split(/\n\s*\n/);
    if (parts.length === batch.length) { batch.forEach((t, i) => this.settle(t, parts[i].replace(/\s*\n\s*/g, ' ').trim())); return; }
    if (batch.length === 1) { this.settle(batch[0], out.replace(/\s*\n\s*/g, ' ').trim()); return; }
    // 对不上就对半拆开并行重翻，宁可多花一次请求也不能张冠李戴
    this.log(`batch misaligned: sent ${batch.length} got ${parts.length}, bisecting`);
    const mid = batch.length >> 1;
    await Promise.all([this.translateBatch(batch.slice(0, mid)), this.translateBatch(batch.slice(mid))]);
  }

  async runBatch(batch) {
    try {
      await this.translateBatch(batch);
      this.onStatus(null);
    } catch (e) {
      this.log('translate failed: ' + e.message);
      if (e.retry) {
        // 限流 / 鉴权过期：放回队头，稍后再来
        this.queue.unshift(...batch.filter(t => this.pending.has(t)));
        this.backoffUntil = Date.now() + (e.backoff || 3000);
        this.onStatus(e.status || '翻译接口繁忙，稍后重试');
      } else {
        for (const t of batch) if (this.pending.has(t)) this.fail(t, e);
        this.onStatus('翻译失败：' + e.message);
      }
    }
  }

  async getAuth(force) {
    if (!force && this.auth && Date.now() - this.auth.at < 50 * 60 * 1000) return this.auth;
    if (this.authing) return this.authing;
    this.authing = (async () => {
      // 从 www 起步并跟随跳转，鉴权 GET 与翻译 POST 都用最终 origin
      const res = await fetch(DEFAULT_HOST + '/translator', { headers: { 'User-Agent': UA }, redirect: 'follow' });
      const html = await res.text();
      const origin = pageOrigin(res.url || DEFAULT_HOST + '/translator', DEFAULT_HOST);
      const cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map(c => c.split(';')[0]).join('; ');
      const IG = (html.match(/IG:"([^"]+)"/) || [])[1];
      const IID = (html.match(/data-iid="([^"]+)"/) || [])[1] || 'translator.5023';
      const m = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)/);
      if (!IG || !m) throw new Error('必应翻译页面结构变了，拿不到鉴权参数');
      this.origin = origin;
      this.auth = { IG, IID, key: m[1], token: m[2], cookie, at: Date.now(), origin };
      return this.auth;
    })().finally(() => { this.authing = null; });
    return this.authing;
  }

  async request(text, retried) {
    const a = await this.getAuth(false);
    const host = a.origin || this.origin || DEFAULT_HOST;
    const url = `${host}/ttranslatev3?isVertical=1&IG=${a.IG}&IID=${a.IID}.${this.seq++}`;
    const body = new URLSearchParams({ fromLang: this.from, to: this.to, text, token: a.token, key: a.key, tryFetchingGenderDebiasedTranslations: 'true' });
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 10000);
    let res, txt;
    try {
      res = await fetch(url, {
        method: 'POST', signal: ctl.signal,
        headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', cookie: a.cookie, Referer: host + '/translator' },
        body,
      });
      txt = await res.text();
    } catch (e) {
      const err = new Error(e.name === 'AbortError' ? '请求超时' : '网络错误：' + e.message);
      err.retry = true; err.backoff = 3000; err.status = '网络不通，稍后重试';
      throw err;
    } finally { clearTimeout(to); }

    if (res.status === 429) { const e = new Error('429'); e.retry = true; e.backoff = 8000; e.status = '翻译接口限流，8 秒后重试'; throw e; }
    let j = null;
    try { j = JSON.parse(txt); } catch {}
    // token 过期时接口返回 200 + {"statusCode":400/401...} 或空串
    const ok = Array.isArray(j) && j[0] && j[0].translations;
    if (!ok) {
      const contentType = (res.headers && res.headers.get('content-type')) || '';
      const bodyLen = txt == null ? 0 : String(txt).length;
      const emptyOrHtml = !bodyLen || !String(txt).trim() || /text\/html/i.test(contentType);
      if (emptyOrHtml) {
        this.log(`接口返回异常 (${res.status}) content-type=${contentType || '(none)'} bodyLen=${bodyLen}`);
        // 先刷新鉴权再试一次；仍是空 body / html 则结束 Promise，避免空 200 把界面卡死
        if (!retried) { await this.getAuth(true); return this.request(text, true); }
        const e = new Error(`接口返回异常 (${res.status}) content-type=${contentType || '(none)'} bodyLen=${bodyLen}`);
        e.retry = false;
        e.status = '翻译接口返回异常';
        throw e;
      }
      if (!retried) { await this.getAuth(true); return this.request(text, true); }
      const e = new Error(`接口返回异常 (${res.status}) content-type=${contentType || '(none)'} bodyLen=${bodyLen} ${String(txt).slice(0, 120)}`);
      e.retry = true; e.backoff = 10000; e.status = '翻译接口异常，10 秒后重试';
      throw e;
    }
    return j[0].translations[0].text;
  }
}

module.exports = { Translator };
