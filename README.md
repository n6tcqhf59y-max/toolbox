# 工具箱

Windows 上的桌面小工具集合，窗口是玻璃外壳。程序用 Electron 跑。

## 安装

需要本机已有 Node.js。在这个目录打开终端，执行：

```
npm install
```

## 启动

任选一种：

- 双击 `启动工具箱.vbs`（不弹出命令行窗口）
- 双击 `启动工具箱.bat`
- 在这个目录执行 `npm start`

## 个人数据

设置、缓存和钉图历史不在这个代码目录里，在本机：

`%APPDATA%\toolbox`

也就是 `C:\Users\<用户名>\AppData\Roaming\toolbox\`。

| 路径 | 内容 |
| --- | --- |
| `settings.json` | 界面设置 |
| `toolbox.log` | 运行日志 |
| `pin-history\` | 钉图历史 |
| `screenshot-translate.json`、`select-translate.json`、`select-translate-zh.json`、`select-translate-en.json`、`translate-cache.json` | 翻译缓存和设置 |
| `live-caption-zh.json`、`live-caption-en.json`、`live-caption-cache.json` | 实时字幕的翻译缓存 |
| `screen-record.json`、`screen-translate-panel.json`、`media-grab.json` | 录屏、屏幕翻译、抓取的设置 |
| `browser-ext\`、`browser-ext-headless\`、`media-cache\`、`bin\` | 浏览器扩展副本、媒体缓存、下载的 yt-dlp |

截图另存和动图默认在「图片\工具箱」，录屏默认在「视频\工具箱」。有的抓取结果默认存到桌面。
