// 微软 Edge「大声朗读」的在线神经语音（免费、无需账号）→ 返回 mp3 Buffer。
//
// 协议照 edge-tts：wss://speech.platform.bing.com/.../readaloud/edge/v1，
// 查询串带 TrustedClientToken 和 Sec-MS-GEC（按 5 分钟取整的 Windows 时间刻度 + token 做 SHA256）。
// 先发 speech.config 定输出格式，再发 SSML；服务器回二进制帧（2 字节头长 + 头 + mp3 数据），
// 收到 Path:turn.end 结束。
//
// 为什么自己写 WebSocket：Node 自带的 WebSocket（undici）连这个地址直接 error（2026-09 实测），
// 而手工 HTTPS Upgrade 能拿到 101。这里只需要"发两条文本、收若干帧"，最小实现就够。
// ★ User-Agent 里的 Edge 版本号会被校验：2026-09 实测 Edg/130 → 403，Edg/140 → 101。
// ★ 2026-10 服务器改成只认 v2 鉴权串（edge-gec.js，版本串前缀 "2-"），老的 SHA256 串任何版本号都 403
//   ——之前"大部分时候只能用系统语音"就是这个。再 403 先对照 rany2/edge-tts 的 drm.py / constants.py 有没有又改。
// 403 时按服务器 Date 头校正本机时钟偏差再试一次（鉴权串按 5 分钟取整，钟偏了就对不上）。

const https = require('https')
const crypto = require('crypto')
const { secMsGecV2 } = require('./edge-gec')

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM = '143.0.3650.75'
const MAJOR = CHROMIUM.split('.')[0]
const GEC_VERSION = '2-' + CHROMIUM
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${MAJOR}.0.0.0 Safari/537.36 Edg/${MAJOR}.0.0.0`

let skewSec = 0
const secMsGec = () => secMsGecV2(Date.now() / 1000 + skewSec, TOKEN)
const muid = () => crypto.randomBytes(16).toString('hex').toUpperCase()

// 客户端发帧必须加掩码
function frame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  const head = len < 126 ? Buffer.from([0x81, 0x80 | len])
    : len < 65536 ? Buffer.from([0x81, 0x80 | 126, len >> 8, len & 255])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(len), 2); return b })()
  const mask = crypto.randomBytes(4)
  for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3]
  return Buffer.concat([head, mask, payload])
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

async function synthesize(text, voice, opts) {
  try {
    return await synthesizeOnce(text, voice, opts)
  } catch (e) {
    if (e.status !== 403 || !e.serverDate) throw e
    const d = Date.parse(e.serverDate)
    if (!Number.isFinite(d)) throw e
    const before = skewSec
    skewSec = (d - Date.now()) / 1000
    if (Math.abs(skewSec - before) < 5) throw e   // 时钟本来就准，不是偏差的问题，重试也没用
    return synthesizeOnce(text, voice, opts)
  }
}

function synthesizeOnce(text, voice, { timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = crypto.randomUUID().replace(/-/g, '')
    const path = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TOKEN}` +
      `&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=${GEC_VERSION}&ConnectionId=${conn}`
    let done = false, sock = null
    const fail = (e) => { if (done) return; done = true; clearTimeout(timer); try { sock && sock.destroy() } catch {}; reject(e) }
    const timer = setTimeout(() => fail(new Error('在线语音超时')), timeoutMs)
    const req = https.request({
      host: 'speech.platform.bing.com', path, agent: false,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold', 'User-Agent': UA,
        Pragma: 'no-cache', 'Cache-Control': 'no-cache',
        'Accept-Encoding': 'gzip, deflate, br, zstd', 'Accept-Language': 'en-US,en;q=0.9',
        Cookie: `muid=${muid()};`,
      },
    })
    req.on('response', (res) => {
      res.resume()
      fail(Object.assign(new Error(`在线语音拒绝连接 HTTP ${res.statusCode}`), { status: res.statusCode, serverDate: res.headers.date }))
    })
    req.on('error', (e) => fail(new Error('在线语音网络错误：' + e.message)))
    req.on('upgrade', (_res, s) => {
      sock = s
      const ts = new Date().toString()
      s.write(frame(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
        '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}'))
      s.write(frame(`X-RequestId:${conn}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n` +
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'>` +
        `<prosody pitch='+0Hz' rate='+0%' volume='+0%'>${esc(text)}</prosody></voice></speak>`))

      let buf = Buffer.alloc(0)
      const audio = []
      let frag = null // 分片消息累积 { op, parts }
      const onMessage = (op, data) => {
        if (op === 1) {
          if (data.toString('utf8').includes('Path:turn.end')) {
            done = true; clearTimeout(timer); s.destroy()
            const mp3 = Buffer.concat(audio)
            if (mp3.length) resolve(mp3); else reject(new Error('在线语音没有返回音频'))
          }
        } else if (op === 2 && data.length >= 2) {
          const hl = data.readUInt16BE(0)
          if (data.slice(2, 2 + hl).toString('utf8').includes('Path:audio')) audio.push(data.slice(2 + hl))
        }
      }
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        for (;;) {
          if (buf.length < 2) return
          const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f
          let len = buf[1] & 0x7f, off = 2
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
          if (buf.length < off + len) return
          const data = buf.slice(off, off + len)
          buf = buf.slice(off + len)
          if (op === 8) return fail(new Error('在线语音连接被关闭'))
          if (op === 9 || op === 10) continue
          if (op === 0) { if (frag) { frag.parts.push(data); if (fin) { onMessage(frag.op, Buffer.concat(frag.parts)); frag = null } } continue }
          if (!fin) { frag = { op, parts: [data] }; continue }
          onMessage(op, data)
        }
      })
      s.on('error', (e) => fail(e))
      s.on('close', () => fail(new Error('在线语音连接断开')))
    })
    req.end()
  })
}

const VOICES = { zh: 'zh-CN-XiaoxiaoNeural', en: 'en-US-AriaNeural' }

module.exports = { synthesize, VOICES }
