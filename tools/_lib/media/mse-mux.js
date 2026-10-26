// 把浏览器助手交来的页面缓存（ext-bridge dump 出的每条轨道一个 .bin）拼成能播的文件。
// .bin = 一串记录：[float64 timestampOffset][uint32 长度][uint32 1=初始化段][数据]，第一条是初始化段。
//
// fMP4（绝大多数网站）：初始化段 + moof/mdat 片段。播放器会回头重拉、拖进度会乱序、切清晰度回切会重复，
//   所以按片段的 tfdt（÷ 时间刻度 + 当时的 timestampOffset）排序、同一时刻只留第一份；
//   timestampOffset 不为 0 的（shaka 多段）把绝对时间写回 tfdt。SourceBuffer 是 sequence 模式的按追加顺序不动。
// WebM 等其它格式：初始化段 + 数据按追加顺序直接接起来。
//
// muxCache({ tracks, mode, audioFormat, outBase, log }) → Promise<{ ok, file?, error? }>
//   tracks = ext-bridge dump 结果里的 tracks（{ file, kind, mime, mode }）；outBase = 不带扩展名的成品路径

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { findFfmpeg } = require('../ffmpeg')

function* records(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(16)
    let pos = 0
    for (;;) {
      if (fs.readSync(fd, head, 0, 16, pos) < 16) return
      const tso = head.readDoubleLE(0), len = head.readUInt32LE(8), init = head.readUInt32LE(12) === 1
      const data = Buffer.alloc(len)
      if (fs.readSync(fd, data, 0, len, pos + 16) < len) return
      pos += 16 + len
      yield { tso, init, data }
    }
  } finally { fs.closeSync(fd) }
}

// ---- mp4 盒子 ----
function boxSize(b, p) {
  let size = b.readUInt32BE(p), hdr = 8
  if (size === 1) { if (p + 16 > b.length) return null; size = Number(b.readBigUInt64BE(p + 8)); hdr = 16 }
  else if (size === 0) size = b.length - p
  return { size, hdr, type: b.toString('latin1', p + 4, p + 8) }
}
function children(b, start, end) {
  const out = []
  let p = start
  while (p + 8 <= end) {
    const h = boxSize(b, p)
    if (!h || h.size < h.hdr || p + h.size > end) break
    out.push({ type: h.type, start: p, body: p + h.hdr, end: p + h.size })
    p += h.size
  }
  return out
}
const find = (b, box, type) => children(b, box.body, box.end).filter((c) => c.type === type)

// 初始化段里每条轨道的时间刻度：track_ID → timescale
function timescales(init) {
  const map = new Map()
  for (const moov of children(init, 0, init.length).filter((x) => x.type === 'moov')) {
    for (const trak of find(init, moov, 'trak')) {
      const tkhd = find(init, trak, 'tkhd')[0]
      const mdhd = (find(init, trak, 'mdia')[0] && find(init, find(init, trak, 'mdia')[0], 'mdhd')[0])
      if (!tkhd || !mdhd) continue
      const id = init.readUInt32BE(tkhd.body + (init[tkhd.body] === 1 ? 20 : 12))
      const ts = init.readUInt32BE(mdhd.body + (init[mdhd.body] === 1 ? 20 : 12))
      if (ts) map.set(id, ts)
    }
  }
  return map
}

// moof 里的起始时间（秒，含 timestampOffset）；tso ≠ 0 时顺手把绝对时间写回 tfdt
function fragTime(moof, scales, tso) {
  let first = null
  for (const traf of children(moof, 8, moof.length).filter((x) => x.type === 'traf')) {
    const tfhd = find(moof, traf, 'tfhd')[0], tfdt = find(moof, traf, 'tfdt')[0]
    if (!tfhd || !tfdt) continue
    const id = moof.readUInt32BE(tfhd.body + 4)
    const ts = scales.get(id) || scales.values().next().value || 90000
    const v1 = moof[tfdt.body] === 1
    const raw = v1 ? Number(moof.readBigUInt64BE(tfdt.body + 4)) : moof.readUInt32BE(tfdt.body + 4)
    const t = raw / ts + tso
    if (tso) {
      const nv = Math.max(0, Math.round(t * ts))
      if (v1) moof.writeBigUInt64BE(BigInt(nv), tfdt.body + 4)
      else if (nv <= 0xffffffff) moof.writeUInt32BE(nv, tfdt.body + 4)
    }
    if (first === null) first = t
  }
  return first
}

const isMp4Init = (b) => b.length >= 8 && ['ftyp', 'moov'].includes(b.toString('latin1', 4, 8))

// 一条轨道 .bin → 能读的单轨文件
function buildTrack(tr, outBase) {
  const it = records(tr.file)
  const first = it.next().value
  if (!first || !first.init) throw new Error('缓存缺开头（助手装上之前视频就开始放了），按 F5 刷新页面重新播放')
  if (!isMp4Init(first.data)) {
    const out = outBase + (/webm/i.test(tr.mime) ? '.webm' : '.bin')
    fs.writeFileSync(out, first.data)
    for (const r of it) fs.appendFileSync(out, r.data)
    return { file: out, frags: 0 }
  }
  const scales = timescales(first.data)
  const tmp = outBase + '.frags'
  const fd = fs.openSync(tmp, 'w')
  const index = []
  let off = 0, carry = Buffer.alloc(0), carryTso = 0, frag = null
  const flush = () => {
    if (!frag) return
    const buf = Buffer.concat(frag.parts)
    const t = fragTime(frag.parts[0], scales, frag.tso)
    fs.writeSync(fd, buf)
    index.push({ off, len: buf.length, key: t === null ? null : Math.round(t * 1000), n: index.length })
    off += buf.length
    frag = null
  }
  for (const r of it) {
    const b = carry.length ? Buffer.concat([carry, r.data]) : r.data
    let p = 0
    while (p + 8 <= b.length) {
      const h = boxSize(b, p)
      if (!h || p + h.size > b.length) break
      if (h.size < h.hdr) { p = b.length; break }   // 坏数据，丢掉这条剩下的
      const box = Buffer.from(b.subarray(p, p + h.size))
      const tso = p < carry.length ? carryTso : r.tso
      if (h.type === 'moof') { flush(); frag = { parts: [box], tso } }
      else if (['styp', 'sidx', 'prft', 'emsg', 'ftyp', 'moov', 'free', 'skip'].includes(h.type)) flush()
      else if (frag) frag.parts.push(box)
      p += h.size
    }
    carryTso = p < carry.length ? carryTso : r.tso
    carry = Buffer.from(b.subarray(p))
  }
  flush()
  fs.closeSync(fd)

  let order = index
  if (tr.mode !== 'sequence' && index.every((x) => x.key !== null)) {
    order = [...index].sort((a, b) => a.key - b.key || a.n - b.n)
    order = order.filter((x, i) => i === 0 || x.key !== order[i - 1].key)
  }
  const out = outBase + '.mp4'
  const src = fs.openSync(tmp, 'r'), dst = fs.openSync(out, 'w')
  fs.writeSync(dst, first.data)
  for (const x of order) {
    const buf = Buffer.alloc(x.len)
    fs.readSync(src, buf, 0, x.len, x.off)
    fs.writeSync(dst, buf)
  }
  fs.closeSync(src); fs.closeSync(dst)
  fs.unlinkSync(tmp)
  return { file: out, frags: order.length, dropped: index.length - order.length }
}

function uniquePath(base, ext) {
  let p = base + ext, i = 2
  while (fs.existsSync(p)) p = `${base} (${i++})${ext}`
  return p
}

function runFfmpeg(args, log) {
  return new Promise((resolve) => {
    const ff = findFfmpeg()
    if (!ff) return resolve({ ok: false, error: '没找到 ffmpeg。装一个：winget install Gyan.FFmpeg' })
    log('ffmpeg ' + args.join(' '))
    const p = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000) })
    p.on('exit', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: err.trim().split(/\r?\n/).pop() || 'ffmpeg 退出码 ' + code }))
    p.on('error', (e) => resolve({ ok: false, error: e.message }))
  })
}

async function muxCache({ tracks, mode, audioFormat = 'mp3', outBase, log = () => {} }) {
  const work = path.dirname(tracks[0].file)
  let use = tracks
  if (mode === 'audio') {
    const a = tracks.filter((t) => t.kind === 'audio')
    use = a.length ? [a.sort((x, y) => y.bytes - x.bytes)[0]] : tracks.filter((t) => t.kind === 'av').slice(0, 1)
    if (!use.length) return { ok: false, error: '缓存里没有声音' }
  } else {
    const v = tracks.filter((t) => t.kind !== 'audio').sort((x, y) => y.bytes - x.bytes)[0]
    const a = tracks.filter((t) => t.kind === 'audio').sort((x, y) => y.bytes - x.bytes)[0]
    use = [v, a].filter(Boolean)
    if (!v) return { ok: false, error: '缓存里没有画面' }
  }
  const built = []
  try {
    for (const tr of use) {
      const b = buildTrack(tr, path.join(work, `built${tr.t}`))
      log(`缓存轨道 ${tr.kind} ${tr.mime} → ${path.basename(b.file)} 片段 ${b.frags}${b.dropped ? ' 去重 ' + b.dropped : ''}`)
      built.push({ ...tr, built: b.file })
    }
  } catch (e) { return { ok: false, error: e.message } }

  const args = []
  built.forEach((t) => args.push('-i', t.built))
  let out
  if (mode === 'audio') {
    const aac = /mp4a/i.test(built[0].mime) || built[0].kind === 'audio' && /mp4/i.test(built[0].mime) && !/opus|flac|ac-3|ec-3/i.test(built[0].mime)
    const ext = audioFormat === 'm4a' ? '.m4a' : '.mp3'
    out = uniquePath(outBase, ext)
    args.push('-map', '0:a:0', '-vn')
    if (ext === '.mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2')
    else if (aac) args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', '192k')
  } else {
    const allWebm = built.every((t) => t.built.endsWith('.webm'))
    const allMp4 = built.every((t) => t.built.endsWith('.mp4'))
    const ext = allMp4 ? '.mp4' : allWebm ? '.webm' : '.mkv'
    out = uniquePath(outBase, ext)
    const hasAudioTrack = built.some((t) => t.kind === 'audio')
    built.forEach((t, i) => {
      if (t.kind !== 'audio') args.push('-map', `${i}:v:0`)
      if (t.kind === 'audio' || (t.kind === 'av' && !hasAudioTrack)) args.push('-map', `${i}:a:0?`)
    })
    args.push('-c', 'copy')
    if (ext === '.mp4') args.push('-movflags', '+faststart')
  }
  args.push(out)
  const r = await runFfmpeg(args, log)
  if (!r.ok) { try { fs.unlinkSync(out) } catch {} return { ok: false, error: '合成失败：' + r.error } }
  return { ok: true, file: out }
}

module.exports = { muxCache, buildTrack }
