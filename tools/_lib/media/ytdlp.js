// yt-dlp 封装：解析网页里的视频（-J）、按选的清晰度下载 / 只取音频。
// yt-dlp.exe 不随工具箱带，第一次用时从 GitHub 下到 userData/bin（约 18MB），之后每 7 天后台自更新一次
// （网站改版后旧版常常解析不了）。合并音视频 / 转 mp3 用工具箱找到的 ffmpeg。
// YouTube 现在要 JS 运行时解签名：有 node 用 node，没有就借 Electron 自己当 node（ELECTRON_RUN_AS_NODE）。
//
// ensure(userData, onProgress(pct)) → Promise<exe 路径>
// probe(userData, url) → { proc, done: Promise<info> }        info = { title, duration, heights[], isLive, extractor }
// download(userData, { url, mode, height, audioFormat, dir, onProgress }) → { done: Promise<{ ok, file?, error?, canceled? }>, cancel() }
//   mode 'video' | 'audio'；height 0 = 最高；audioFormat 'mp3' | 'm4a'
//   headers { Referer, Cookie, ... } 和 name（不带扩展名的文件名）给"页面直接播放的视频文件"用：网站常校验来源页和登录 cookie
//   cookies = Netscape 格式 cookie 文件路径（浏览器助手从用户浏览器取的登录信息，见 downloader.js），probe 也认
//   onProgress({ pct, speed, eta, part: '画面' | '声音' | '文件' | '合并' | '转码' })

const fs = require('fs')
const path = require('path')
const { spawn, execFileSync, execFile } = require('child_process')
const { findFfmpeg } = require('../ffmpeg')

const URL_EXE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
const exePath = (userData) => path.join(userData, 'bin', 'yt-dlp.exe')

let ensuring = null
function ensure(userData, onProgress = () => {}) {
  const exe = exePath(userData)
  if (fs.existsSync(exe)) { maybeUpdate(exe); return Promise.resolve(exe) }
  if (ensuring) return ensuring
  ensuring = (async () => {
    fs.mkdirSync(path.dirname(exe), { recursive: true })
    const res = await fetch(URL_EXE, { redirect: 'follow' })
    if (!res.ok) throw new Error(`下载 yt-dlp 失败（HTTP ${res.status}）`)
    const total = +res.headers.get('content-length') || 0
    const tmp = exe + '.download'
    const out = fs.createWriteStream(tmp)
    let got = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.length
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r))
      if (total) onProgress(got / total * 100)
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())))
    if (got < 1e6) { try { fs.unlinkSync(tmp) } catch {} throw new Error('下载到的 yt-dlp 不完整') }
    fs.renameSync(tmp, exe)
    return exe
  })().finally(() => { ensuring = null })
  return ensuring
}

// 每 7 天后台 -U 一次（换文件时 yt-dlp 自己处理；正在用的时候更新会失败，下次再试）
function maybeUpdate(exe) {
  const mark = exe + '.checked'
  let last = 0
  try { last = fs.statSync(mark).mtimeMs } catch {}
  if (Date.now() - last < 7 * 86400e3) return
  try { fs.writeFileSync(mark, new Date().toISOString()) } catch {}
  execFile(exe, ['-U'], { windowsHide: true, timeout: 120e3 }, () => {})
}

let jsRt
function jsRuntimeArgs() {
  if (jsRt === undefined) {
    jsRt = null
    try {
      const p = execFileSync('where.exe', ['node'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).find(Boolean)
      if (p) jsRt = { args: ['--js-runtimes', 'node:' + p.trim()], env: {} }
    } catch {}
    if (!jsRt) jsRt = { args: ['--js-runtimes', 'node:' + process.execPath], env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return jsRt
}

function baseArgs() {
  const args = ['--no-playlist', '--no-warnings', '--encoding', 'utf-8', ...jsRuntimeArgs().args]
  const ff = findFfmpeg()
  if (ff) args.push('--ffmpeg-location', path.dirname(ff))
  return args
}
function run(exe, args) {
  return spawn(exe, args, {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...jsRuntimeArgs().env },
  })
}

// yt-dlp 的英文报错 → 给用户看的一句话
function friendlyError(stderr) {
  const lines = String(stderr || '').split(/\r?\n/).filter((l) => /ERROR/.test(l))
  const raw = (lines.pop() || String(stderr || '').trim().split(/\r?\n/).pop() || '').replace(/^.*?ERROR:\s*/, '')
  if (/Unsupported URL|no video formats|No video could be found|Unable to extract|not a valid URL/i.test(raw)) return { msg: '这个页面没找到能直接下载的视频', raw, unsupported: true }
  if (/DRM/i.test(raw)) return { msg: '视频有 DRM 加密，没法直接下载', raw, unsupported: true }
  if (/sign in|log ?in|login|cookies|confirm you.re not a bot|members|premium|会员|登录/i.test(raw)) return { msg: '要登录 / 会员才能下载这个视频', raw, unsupported: true }
  if (/HTTP Error 403|Forbidden/i.test(raw)) return { msg: '网站拒绝了下载（403）', raw }
  if (/HTTP Error 404|not available|unavailable|private/i.test(raw)) return { msg: '视频不存在或不公开', raw, unsupported: true }
  if (/timed out|getaddrinfo|Connection|network|SSL/i.test(raw)) return { msg: '网络连不上', raw }
  return { msg: raw.slice(0, 120) || '解析失败', raw }
}

function killTree(p) {
  if (!p || p.exitCode !== null) return
  // yt-dlp 会再起 ffmpeg 子进程，只杀 yt-dlp 会留下孤儿；按自己拿到的 PID 连子进程一起杀
  try { execFile('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {}) } catch {}
}

function probe(userData, url, { cookies = '' } = {}) {
  let proc = null, killed = false
  const done = (async () => {
    const exe = await ensure(userData)
    if (killed) throw Object.assign(new Error('canceled'), { canceled: true })
    proc = run(exe, [...baseArgs(), ...(cookies ? ['--cookies', cookies] : []), '-J', '--flat-playlist', url])
    let out = '', err = ''
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (d) => { out += d })
    proc.stderr.on('data', (d) => { err = (err + d).slice(-6000) })
    const code = await new Promise((r) => { proc.on('exit', r); proc.on('error', () => r(-1)) })
    if (killed) throw Object.assign(new Error('canceled'), { canceled: true })
    if (code !== 0 || !out.trim()) { const f = friendlyError(err); throw Object.assign(new Error(f.msg), f) }
    const d = JSON.parse(out)
    if (d._type === 'playlist' && !(d.formats && d.formats.length)) throw Object.assign(new Error('这是个列表页，打开具体某个视频再获取'), { unsupported: true })
    const fm = d.formats || []
    const heights = [...new Set(fm.filter((x) => x.vcodec && x.vcodec !== 'none' && x.height).map((x) => x.height))].sort((a, b) => b - a)
    const hasVideo = heights.length > 0 || fm.some((x) => x.vcodec && x.vcodec !== 'none') || (!fm.length && d.vcodec !== 'none')
    const hasAudio = fm.some((x) => x.acodec && x.acodec !== 'none') || !fm.length || fm.some((x) => !x.acodec)
    return {
      title: d.title || d.fulltitle || '', duration: d.duration || 0, heights, hasVideo, hasAudio,
      isLive: !!d.is_live, extractor: d.extractor_key || d.extractor || '', webpage: d.webpage_url || url,
    }
  })()
  return { done, cancel() { killed = true; killTree(proc) } }
}

// 文件名里别带 Windows 不认的字符；标题太长截到 80 字节（yt-dlp 的 .80B）
function download(userData, { url, mode = 'video', height = 0, audioFormat = 'mp3', dir, headers = {}, name = '', cookies = '', onProgress = () => {} }) {
  let proc = null, canceled = false
  const done = (async () => {
    const exe = await ensure(userData)
    if (canceled) return { ok: false, canceled: true }
    fs.mkdirSync(dir, { recursive: true })
    const before = new Set(fs.readdirSync(dir))   // 取消时只清理这次新冒出来的半截文件
    const args = [...baseArgs(), '--newline', '--progress', '--windows-filenames', '--no-mtime',
      '-o', path.join(dir, name ? name.replace(/%/g, '%%') + '.%(ext)s' : '%(title).80B.%(ext)s'),
      '--progress-template', 'download:@P %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.vcodec)s|%(info.acodec)s',
      '--print', 'after_move:@F %(filepath)s', '--no-simulate']
    if (mode === 'audio') {
      args.push('-f', audioFormat === 'm4a' ? 'ba[ext=m4a]/ba/b' : 'ba/b', '-x', '--audio-format', audioFormat, '--audio-quality', '0')
    } else {
      const h = height > 0 ? `[height<=${height}]` : ''
      // 同清晰度优先 h264 + m4a（系统自带播放器都能放），合成 mp4
      args.push('-f', `bv*${h}+ba/b${h}/bv*+ba/b`, '-S', 'res,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4')
    }
    for (const [k, v] of Object.entries(headers)) if (v) args.push('--add-header', `${k}:${v}`)
    if (cookies) args.push('--cookies', cookies)
    args.push(url)
    proc = run(exe, args)
    let file = null, err = '', lineBuf = ''
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (d) => {
      lineBuf += d
      let i
      while ((i = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, i).trim(); lineBuf = lineBuf.slice(i + 1)
        if (line.startsWith('@F ')) file = line.slice(3).trim()
        else if (line.startsWith('@P ')) {
          const [pct, speed, eta, vc, ac] = line.slice(3).split('|').map((x) => x.trim())
          const part = vc && vc !== 'none' && vc !== 'NA' ? (ac && ac !== 'none' && ac !== 'NA' ? '文件' : '画面') : (ac && ac !== 'none' && ac !== 'NA' ? '声音' : '文件')
          onProgress({ pct: parseFloat(pct) || 0, speed: speed === 'NA' ? '' : speed.replace('iB', 'B'), eta: eta === 'NA' ? '' : eta, part })
        } else if (/^\[(Merger|ExtractAudio|VideoConvertor|FixupM3u8)\]/.test(line)) {
          onProgress({ pct: 100, speed: '', eta: '', part: /Merger/.test(line) ? '合并' : '转码' })
        }
      }
    })
    proc.stderr.on('data', (d) => { err = (err + d).slice(-6000) })
    const code = await new Promise((r) => { proc.on('exit', r); proc.on('error', () => r(-1)) })
    if (canceled) {
      // taskkill 后 yt-dlp 留下的 .part / .ytdl / 分轨临时文件（xxx.f30080.mp4）
      await new Promise((r) => setTimeout(r, 300))
      for (const n of fs.readdirSync(dir)) {
        if (before.has(n) || !/\.(part|ytdl)$|\.part-Frag\d+|\.f\d+\.\w+$|\.temp\.\w+$/i.test(n)) continue
        try { fs.unlinkSync(path.join(dir, n)) } catch {}
      }
      return { ok: false, canceled: true }
    }
    if (code === 0 && file && fs.existsSync(file)) return { ok: true, file }
    const f = friendlyError(err)
    return { ok: false, error: f.msg, raw: f.raw }
  })().catch((e) => ({ ok: false, error: e.message }))
  return { done, cancel() { canceled = true; killTree(proc) } }
}

module.exports = { ensure, probe, download, exePath }
