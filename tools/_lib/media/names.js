// 文件名相关的小工具（小部件 widget.js 和视频下载器 downloader.js 共用）

const fs = require('fs')
const path = require('path')

// 文件名用的标题：去掉末尾的话题标签（抖音「… #詹姆斯 #篮球」）和网站后缀（「 - 抖音」「_哔哩哔哩_bilibili」）
function niceTitle(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim().replace(/\s*(展开|收起)$/, '')   // 抖音描述折叠时末尾带「展开」按钮的字
  t = t.replace(/\s*[-_|–—]\s*(抖音|哔哩哔哩.*|bilibili|YouTube|优酷.*|腾讯视频|爱奇艺.*|西瓜视频|快手|微博视频|好看视频)\s*$/i, '').trim()
  const noTags = t.replace(/(\s*#[^\s#]+)+\s*$/, '').trim()
  return noTags.length >= 2 ? noTags : t
}

// Windows 文件名里不能有的字符换成空格，截到 80 字
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)

// dir 里 name.ext 已经有了就加 (2)、(3)…，返回不带扩展名的名字
function freeName(dir, name, ext) {
  let n = name, i = 2
  while (fs.existsSync(path.join(dir, n + ext))) n = `${name} (${i++})`
  return n
}

module.exports = { niceTitle, safeName, freeName }
