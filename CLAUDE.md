# 工具箱

独立 Electron 小软件，外观（折射玻璃 shader、背景快照、无边框窗口、主进程驱动拖动）照搬
`C:\projects-claude\claude code`。那边是参考实现，**只读，不要往那边写代码**。
userData 在 `%APPDATA%\toolbox`（`--verify` 实例用 `toolbox-verify`）。

## 铁律
- **改了主进程代码（main.js、tools/*/tool.js、_lib/*.js）要让用户彻底退出工具箱（托盘 → 退出）再打开**，Ctrl+R 只重载窗口页面，
  require 过的模块不会重新加载（2026-10 录屏麦克风修复因此没生效，用户白录了一段）。只改了 .html 页面的才能 Ctrl+R。
- 用户日常在「Claude Code」桌面版里工作，它也是 electron.exe。**绝不按进程名杀 electron**，
  只按自己 `Start-Process -PassThru` 拿到的 PID 杀。
- 验证开一次性实例：argv 带 `--verify`（独立 userData、不进托盘），CDP 端口参数放在 app 路径前面。

## 背景快照刷新
规则与参考项目逐条一致（参考项目改了这里要跟着改）：first-load / focus 停留 1.2s / blur 3s 兜底 /
前台窗口轮询 / **身后 z 序指纹**（自己在前台时的盲区，几何变立刻刷、只改标题限 10s 一次）/
空闲心跳 30s（sha1 相同不发）/ 显示器变化；全局 3s 节流只延后不丢弃。
诊断看 `userData\capture.log`（每次触发、节流、跳过原因、耗时都记）。

## 工具插件接口
`tools/<id>/tool.js`，启动时扫描，require 失败只记 `userData/toolbox.log`。导出：
`{ id, name, desc, icon, hotkey?, init(ctx), start(), stop(), isOn(), dispose() }`，
`ctx = { app, userData, log, setStatus(text), notifyState(on), mainWindow() }`。
有 hotkey 的由外壳注册 globalShortcut；托盘菜单每个工具一个勾选项。
**动作型工具**（`kind: 'action'`）改导出 `run(opts)`：按一下执行一次，promise 在交互结束（截完/取消）时 resolve。
卡片没有开关按钮，**两类工具点卡片的意思不一样**（2026-10 用户要求，main.js `hasHotkey` = 工具导出了 hotkey）：
- **截图、选字翻译有快捷键**（屏幕翻译也有 Alt+E，但带 `instant: true`，按下一类处理）：点卡片 = 启用/停用（只管快捷键注册与否，关掉的记在 settings.json 的 `hotkeyOff`），用起来靠快捷键 / 托盘。
- **其它工具一律不设快捷键（tool.js 别再加 hotkey），点卡片 = 马上用**（toolbox-list 里 `instant: true`）：开关型点一下 start、再点 stop
  （`toggleRun`，`st.on` 跟着 `st.running`，卡片颜色 = 在运行）；动作型（录屏 / 录动图）`runTool(fromCard)` 执行一次，卡片只闪光不留颜色，
  录制中主窗口一直藏着，用控制条「停止」结束。快捷键设置面板只列截图、选字翻译；settings.hotkeys 里给其它工具存过的键不再生效。
开关型工具运行状态 = `st.running`（工具 `notifyState` 报的就是它），正在运行时右下角一颗呼吸的小绿点（.tool-run-dot）。
**卡片上不写"已开启/未开启"、没有"立即执行"按钮**（用户要求，工具 setStatus 也别带"已开启"字样）：开没开只看颜色，
开 / 关动画：**点下去立刻切**（setOn 乐观更新，不等主进程回话；回话以回话为准，4 秒没回话还原），颜色 = ::after 整体
opacity 交叉渐变 0.45s（开关都是）；开的时候加 litPop 轻弹（`scale` 属性，和 hover 的 transform 互不干扰）+ 斜光扫过（.tool-sheen）+ 图标弹。
**别再用 clip-path 扩散**：试过"停 1 秒从中间扩散""从点击点圆形涌开"，用户嫌前者不好、后者有小卡顿。
开启态颜色用最初那版浅蓝青（radial 0.55/0.18/0.22 + 0.75 描边）：试过 0.8~0.9 饱和渐变 + 外辉光，用户嫌太深，已恢复。
启动时本来开着的加 no-anim 直接铺满。底部只显示快捷键或工具报的状态。悬停 = 上浮 8px + 放大 4% + 投影 + 跟鼠标的柔光（.tool-shine），
transform 过渡期间逐帧 measureCardRects，shader 玻璃才跟得上。动作型工具从卡片不能直接执行，走快捷键或托盘菜单项
（runTool 的 fromCard 藏窗逻辑保留）。
共用件在 `tools/_lib/`（无 tool.js，不会被当工具）：grab.js 抓鼠标所在屏、picker.* 冻结画面框选层。

## 开机启动
☰ 菜单「开机启动」开关 + 托盘菜单同名勾选项，都走 main.js `setAutostart`/`getAutostart`：Electron `setLoginItemSettings`
写 HKCU\…\Run 值 `Toolbox` = `Toolbox.exe <应用目录> --autostart`（exe 固定优先 Toolbox.exe，关的时候 path 要一致才删得掉）。
`--autostart` 启动不弹窗口、只进托盘；撞上已开着的实例也不弹。--verify 实例不碰注册表（恒返回 false）。
**读状态别用 openAtLogin**：Electron 34 读回 Run 值只解析出第一个参数，和写入的 args 永远对不上、恒为 false；
改按 launchItems 里 name === 'Toolbox' 且 enabled（任务管理器「启动应用」里禁用了也会显示关）。

## 图标
源文件 `docs/icon-candidates/final/icon.svg`（大）+ `icon-small.svg`（≤48px 简化版），
`node_modules/electron/dist/electron.exe docs/icon-candidates/final/build.js` 一次生成 appicon.png/ico、tray-*.png，
**并同步桌面 `工具箱.lnk`**：资源管理器按图标路径缓存，原地覆盖 appicon.ico 桌面不会变，
所以 build.js 把 ico 按哈希复制到 `%APPDATA%\toolbox\shortcut-icon-<hash>.ico` 再把快捷方式指过去。换图标别绕开 build.js。

## 快捷键
**截图 Alt+Q · 选字翻译 Alt+W · 屏幕翻译 Alt+E**（选字翻译原 Alt+E，2026-10 用户改；屏幕翻译 2026-10 用户要求加回，其它工具都没有快捷键，点卡片直接用）。
屏幕翻译导出 `instant: true`：有快捷键但点卡片照样直接开 / 关（main.js `isInstant`），快捷键一直注册着、不受卡片影响。
**不用 Ctrl+字母**：全局注册会让浏览器/编辑器里的 Ctrl+W/R/T 全部失效（用户已拍板用 Alt）。
以上是工具自带的默认值，用户可在 ☰ → 快捷键设置 里改：存 settings.json 的 `hotkeys`（只存和默认不同的，'' = 清除），
主进程 `setToolHotkey` 先查和别的工具撞没撞、再试注册查是否被别的程序占用（恢复默认不查占用）。
录键期间 `toolbox-pause-hotkeys` 把全部全局快捷键先注销，不然试 Alt+Q 会直接触发截图。改成 Ctrl+字母允许但面板上会提醒。

## 验证
CDP 驱动 `--verify` 实例。**框选层、钉图这类静态窗口别用 `Page.captureScreenshot`**：页面不出新帧时它永远不返回，
脚本会卡死；改用系统截屏（CopyFromScreen，要先 SetProcessDPIAware）。主窗口有 WebGL 持续出帧，可以用。
销毁窗口的操作（Esc、done）后 CDP 可能收不到回包，evaluate 要带超时。
**框选层/录屏这类测试会盖住整块屏、录下用户屏幕、抢鼠标**：跑之前先问用户此刻能不能让出屏幕；
测完删掉 视频工具箱、图片工具箱 里的测试产物。排除出截屏的窗口（录制红框、控制条）系统截屏也拍不到，
只能用 CDP 查状态。

## 录屏 / 录动图（tools/screen-record、tools/gif-record，核心在 _lib/recorder.js）
ffmpeg **ddagrab**（Desktop Duplication，`-vf hwdownload,format=bgra`）抓选区 → libx264；对不上输出时退回 gdigrab。系统声音：Chromium getDisplayMedia + `audio:'loopback'`（_lib/loopback.*）
→ AudioWorklet 出 48k 双声道 f32 → 命名管道 → 同一个 ffmpeg 的第二路输入。停止 = 断管道 + stdin 写 q。
麦克风（录屏框选层按钮条「麦克风」开关 + ▾ 选设备，记在 userData/screen-record.json）：**_lib/micmix.js 单独一个 ffmpeg 从 dshow 录**
（48k 单声道 f32 → stdout，80Hz 高通），在 Node 里按 loopback 每块电脑声音的节拍取等长一段叠上去（抖动缓冲：攒 80ms 才放、放空补 0 重攒、
积压超 350ms 丢最旧）+ 限幅 → 写进管道。录屏 ffmpeg 永远只收这一路不断的声音。
**两个死路别再走**：① 麦克风走 Chromium getUserMedia 混音 —— AirPods 在 MediaStreamSource 里补零、空洞越拉越长；
② dshow 直接当录屏 ffmpeg 的输入（不管 amix 在不在同一个 filtergraph）—— 麦克风一停 ffmpeg 为音画同步连画面一起等，9 秒视频只剩 16 帧。
**AirPods 麦克风断流的根因（2026-10 才找到，之前误判成系统蓝牙问题）**：只有上行、没有下行时，开麦约 2.5 秒后断流，
之后每 7 秒只送 ~2 秒数据（WASAPI 直接测也一样，15 秒收 5 秒）；同时往同一副耳机的输出端点放声音（全静音也行）就完全连续。
所以 micmix 起麦克风时同时起 `_lib/bt-keepalive.ps1`（C# WASAPI 共享模式往输出端点送 SILENT 缓冲，按设备名括号里那段配输出端点，
stdin 关 = 停），日志「耳机保活 ok …」。剩下开头 1~2 秒没声音是 AirPods 从 A2DP 切到通话模式（HFP）的时间。
Chromium 里那路麦克风只量音量给控制条（loopback `micMix: false`）；dshow 里找不到同名设备（ffmpeg.js `matchDshow`，dshow 名最长 31 字）
或麦克风 ffmpeg 退出 → `setMicMix(true)` 改回 Chromium 混音，录制不中断。原先 Chromium 混音这条退路：**设备按名字传**（deviceId 每个 session 加盐不同，框选层页面和 loopback 分区对不上），
找不到退回系统默认。AnalyserNode 只量麦克风那路，~30 次/秒 lb-level（峰值 + 16 段频谱）→ recorder → 控制条 rec-hud-level，
画成铺在胶囊背景里的一汪颜色（canvas：液面高度走弹簧、几道正弦叠加 + 频谱鼓包、开口时从底部放波纹往上扩散）。
用户否过两版：单独的话筒图标 + 竖条（要融进背景）、背景里一颗颗竖柱（要像颜色/波纹往上涌）。
麦克风录原声：getUserMedia 的 echoCancellation / noiseSuppression / autoGainControl 全关（自动增益几秒后拉高、降噪抹零 → 用户听到"前三四秒好、后面咔咔"）；
麦克风先过 80Hz 高通（ToDesk 虚拟麦克风输出 15Hz 以下近满格的摆动），混音后过 -3dB 限幅器防削顶。
**画面比例**（2026-10 用户要求，两版：第一版是按钮条里的「比例」菜单，用户嫌「框好定住才能选」不灵活，改成现在这版）：picker 按钮的 ratios 字段不进按钮条，
在框选层**顶部显示「画面比例」比例条**（buildDock：自由 / 16:9 / 9:16 / 4:3 / 3:4 / 1:1 / 21:9 / 4:5，一进框选就能点，选区前后都能换，记 screen-record.json 的 ratio）。
选了比例：拖框 dragRect 锁比例（角点贴起点）、已有选区 fitRatio 居中取最大、回车整屏 / 点选窗口也按比例收；结果 res.ratios.ratio。
**选区可拉伸**（picker 选项 resize: true，只有录屏开，别的 picker 不变）：定住后 8 个手柄，hitHandle 靠边 8px 命中，resizeRect：角 = 对角不动 + 锁比例，
上下 / 左右边 = 锁比例时另一维以原中心居中；自由比例时只改一维；框内拖 = 移动。录屏 ffmpeg 的物理尺寸本来就取偶数。
测试：不用盖用户的屏，在 --verify 实例里建一个 x=-5000 的 BrowserWindow 载 picker.html、发 picker-init，再用 webContents.sendInputEvent 点 / 拖（实测可行）。
录屏默认存桌面，保存提示（_lib/toast 的 actions）带「打开文件夹 / 另存为…」，另存为 = 挪走桌面那份，目录记 saveDir。
本机默认麦克风是 ToDesk 虚拟声卡，不是真麦克风（而且一直有超低频大信号）。单测 loopback 时脚本要 `app.on('window-all-closed', () => {})`，不然隐藏窗口一销毁进程就退了。
踩过的坑：
- **本机 ffmpeg 没有 WASAPI 输入，dshow 里也没有立体声混音**，系统声音只能走 Chromium loopback。
- **h264_nvenc 用不了**：驱动 560.94，这版 ffmpeg 要 610+（NVENC API 13.1）。所以用 libx264，大于 1080p 用 superfast。
- **PowerShell `-Command '...' 参数` 时参数不会进 `$args`**，给 PowerShell 传路径走环境变量（util.copyFileToClipboard）。
- **gdigrab 会让选区里的透明窗口一闪一闪**（每帧 BitBlt+CAPTUREBLT 抓桌面 DC，分层/透明窗口和鼠标跟着闪，用户实测），所以换 ddagrab。
  ddagrab 只认 output_idx，日志只给尺寸不给位置：ffmpeg.js `ddaOutputs()` 逐个试编号读 "Opened dxgi output N with dimensions WxH"，
  recorder `ddaOutputFor` 按物理尺寸配显示器（同尺寸按从左到右排），对不上就退回 gdigrab；显示器变化时清缓存，启动 8 秒后后台先探。
  WDA_EXCLUDEFROMCAPTURE 的窗口 ddagrab 同样拍不到（实测）。
- 录制控制条可拖动（用户要求，常挡住要看的东西）：页面 pointerdown（停止按钮除外）+ setPointerCapture → `rec-hud-drag` → 主进程 8ms 轮询鼠标挪窗口；
  不用 -webkit-app-region（透明 + focusable:false 拖不稳）。控制条排除出截屏，拖进选区也不会被录。
- 框选层 mouseup 要用自己的坐标定选区，只靠 mousemove 会被最后一次移动的位置带偏。

## 屏幕翻译（tools/screen-translate）
ocr-worker.ps1（常驻 PowerShell：截屏 + 64px 格子比对 + Windows OCR）→ layout.js（行并段落）
→ translator.js（必应网页翻译 + userData/translate-cache.json）→ overlay.html（透明、点击穿透、
排除出截图的全屏浮层）。只管主显示器。
**防抖：只换真变了的行，只藏字真变了的段**（2026-11）。worker 给每个识别出的行记一张「离背景多远」的亮度差图（StCap.Track，行带 `id`），
每帧有变化就逐行比（StCap.Moved）：只数明确翻转的像素（差 >64 ↔ <24，抗锯齿边缘不算），按一个字高分格、任一格过 3% 就算变 → frame 消息 `moved`。
tool.js onFrame **只按 moved 藏段**（以前按「段落格子一半变了」：Claude Code 这种玻璃窗口身后一变整块背景重绘，字没动也全藏，
实测一秒里 58 段只剩 6 段在显示 = 用户说的"很多英文没翻"；改后稳定 40/53，剩下的是拼音/乱码）。**别改回按像素 / 格子判**。
重识别时 ocr 命令带横条里旧行的 id，worker 回 `olds`（同一帧字是否原样）→ 原样的保留旧识别结果，新 OCR 认到同位置的行丢掉
（明显更宽、后面接了新字的除外）；识别完 `keep` 告诉 worker 还在用哪些 id。文字相同、框差几 px → 沿用旧框只换颜色。
浮层里暂时不在列表的段先 visibility:hidden 留 5 秒，原样回来不重建、不重放淡入。
开 / 关时弹 _lib/notice 胶囊提示（开 = 绿勾、关 = `icon:'off'` 灰叉），只在导出的 start/stop 里弹，显示器变化内部重启不弹；
提示窗同样排除出截图，免得被 OCR 读进去。

**小部件**（2026-10 用户要求，panel.js / panel.html / panel-preload.js）：开着屏幕翻译时屏幕上方一块玻璃胶囊（330×56，默认主屏顶部居中，位置记 userData/screen-translate-panel.json），
shader / 壁纸贴图 / 开场动画和视频下载窗口同一套（panel.html 的 shader 和 GL 代码是从 downloader.html 切下来的，改玻璃要两边一起改）。
开关 = 对当前屏幕开 / 关翻译（tool.js togglePause：teardown 停识别和浮层、boot 恢复，工具仍是开的，小部件还在）；✕ = quitFromPanel（stop + 关闭提示 + ctx.notifyState(false)，卡片 / 托盘跟着关）。
窗口 focusable:false、setAlwaysOnTop screen-saver 再加 1 层（盖过译文浮层）、每次 show 后 excludeFromCapture（不然 OCR 会读到它）。tool.js 里 start/stop 外面是 boot/teardown 两层。
踩过的坑：
- **ocr-worker.ps1 必须带 UTF-8 BOM**：PowerShell 5.1 把无 BOM 的 UTF-8 当 GBK 读，中文注释会把语法搅乱。
- **不能用 `[Console]::In.ReadLineAsync()`**：它是 SyncTextReader，Async 版本照样同步阻塞，截屏循环会卡死。
- PowerShell 默认 DPI-unaware，截图前必须 `SetProcessDpiAwarenessContext(-4)`，否则高缩放下坐标全错。
- **Edge 翻译的免费鉴权 `edge.microsoft.com/translate/auth` 已 404（2026-09）**，改用 `cn.bing.com/ttranslatev3`。
- 批量翻译**用空行 `\n\n` 分隔**：单个 `\n` 时必应会把不带句号的相邻行合并成一句，条数对不上。
- 浮层必须 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，否则 OCR 会读到自己的译文；
  隐藏再显示后 Windows 会重置这个值，所以每次 show 都要重设。
- 英文 OCR 需要系统装 `Language.OCR~~~en-US` 能力包；没有时退回中文包，准确率明显下降。

## 选字翻译（tools/select-translate）
**Alt+W 只弹输入台，整屏划选是输入台标题栏的「划选屏幕」开关**（2026-10 用户要求，以前一按就整屏定住 + 识别）。
Alt+W → grab 鼠标所在屏（只给输入台玻璃当背景）→ freeze.html 铺满（**只有这一个窗口、透明、可聚焦、排除出截屏**：创建即 opacity 0 showInactive，painted 后约 120ms 推到不透明再 focus）。
只有输入台时 body.desk-only：截图画布 / 压暗层不显示（看到真屏幕），页面 mousemove 报 `st-passthrough` → 玻璃以外 setIgnoreMouseEvents 穿透（拖输入台期间不穿透）。
开关打开 → `st-select` → tool.js startSelect：先设穿透（WS_EX_TRANSPARENT，topLevelWindowRects 才会跳过自己）取桌面图标 → 重截一张（窗口排除出截屏，拍不到输入台）→ `st-bg` 换上定住的画面和玻璃纹理 → 识别 → `st-ocr`；
关开关 / 划选中 Esc / 右键 = stopSelect（seq++ 作废没回来的识别），回到只有输入台；只有输入台时 Esc / ✕ / 再按 Alt+W 才退出。300ms 后仍没焦点才全局注册 Esc（只在划选时；
拿到焦点时别注册，输入法里按 Esc 取消候选会被吃掉）。测试：tool.js 解构 grabDisplay 前先把 _lib/grab 的 grabDisplay 换成返回屏外 x=-5000 的假显示器，BrowserWindow.prototype.focus 换空函数，不盖屏不抢焦点。窗口里两种玻璃块：右侧中间的**输入台**（揭幕后先横向展开成窄长条、再往下拉开；
打字中→英、其它→中，Enter 立即翻）和划选后在选区旁弹出的**译文气泡**（原文、译文两行各带朗读按钮，输入台原文/译文也各一个；下方放不下就放上方往上拉开，同时只留一个）。
玻璃本体是页面里的 WebGL shader 画的（和主窗口卡片同一套 SDF 折射），背景纹理 = 定住的截图**预先半分辨率模糊**一张
（边缘像素先外扩再模糊，否则贴屏幕边发暗；shader 里大半径少采样会出颗粒）；每帧量 .glass 的矩形/圆角/opacity，变了才重画。
识别：**PaddleOCR**（_lib/ppocr：PP-OCRv4 移动版 det/rec ONNX，取自 RapidOCR，onnxruntime-node 跑；keys.txt 是 rec 模型元数据里导出的字典）。
检测走 DirectML、识别走 CPU、每批 4 条，2560×1080 整屏约 1.1 秒（实测：识别走显卡每批宽度不同要重编译反而慢；批 4 最快）；
init 后 3 秒按主屏尺寸预热。字的位置由 CTC 时间步推出（划选到字）。起不来时退回 Windows OCR（ocr-image.ps1 + ocr.js 合并，截图翻译仍用它）。
**Windows OCR 认不了桌面图标名**（照片上带阴影的白字），放大/反相都救不回来，所以换的引擎。
分区（regions.js）：并排的图标名会被检测连成一行、字距和名字内部一样，光看文字切不开 →
_lib/win32.js `desktopIconLabels()` 给桌面 SysListView32 发 LVM_GETITEMRECT(LVIR_LABEL)/LVM_GETITEMTEXTW（结构放 explorer 进程内存，
**UIA 在桌面列表上拿不到子项**），拿到每个图标名的矩形和完整名字；被窗口挡住 30% 以上的不用（窗口矩形要在定住窗口创建前取）。
行按图标切开、同一图标的两行并成一个区域、其余上下挨着的行也并；正好选中一整个图标名时用完整文件名翻译。
划选（像浏览器）：toks 摊到每个字（词带 cs 字位置），拖动两头扩到整词（英文半个词没法翻、汉字等于按字）；
单击 = 那个词，双击 = 一行，三击 = 整个区域（以前双击就选整区域，手快点两下就"强制全选"）。
空格：rec 常吞掉英文词间空格（"ClaudeCode"），字位置按 8px 时间步估、看不出空隙 → ppocr `fillSpaces` 回原图按列找空白
（几乎整行高，只看中段会把 T 的横杠切掉成 "T he"；宽 ≥ 字高 0.32；数字之间不补，否则 "2011" → "201 1"）；
regions.toWords 另按中位字距 1.75 倍兜底断词。
翻译复用 screen-translate/translator.js（加了 `to` 参数；中→英、→中各一个实例、各自缓存文件）。
朗读：_lib/edge-tts.js（Edge 在线神经语音，自写最小 WebSocket 客户端）→ mp3 给面板播放；失败退回 speechSynthesis（系统 Huihui/Zira）。
踩过的坑：
- **Edge 朗读接口校验 UA 里的 Edge 版本号**：Edg/130 → 403，Edg/140 → 101（2026-09）。
- **2026-10 鉴权串改成 v2**（_lib/edge-gec.js，照搬 rany2/edge-tts drm.py：CS64 + 改过常量的 SHA-256，`16hex-64hex`，版本串前缀 `2-`），
  老算法任何版本号都 403——用户"大部分时候只能用系统语音"就是它。再 403 先对照上游 drm.py / constants.py；只调版本号没用。
- Node 自带的 WebSocket 连这个接口直接 error，手工 HTTPS Upgrade 才行。
- ocr-image.ps1 同样必须带 UTF-8 BOM。

## 截图画图（picker 的 `draw` 选项，只有截图开）
选区定住后按钮条最前面一组工具：矩形 / 圆圈（Shift 正方/正圆）/ 箭头 / 画笔 / 文字 + 6 色 + 3 档粗细（文字 16/22/32）+ 撤销（Ctrl+Z）。
形状存 DIP 坐标，画在物理分辨率的 #ink canvas 上、clip 到选区；**画过东西选区就锁住**（不能拖动/重框，撤销到空才解锁），
右键先收文字/工具，画过时右键不撤选区。文字 = 选区里点一下出虚线输入框（Enter 完成、Shift+Enter 换行、Esc 放弃；
全局注册的 Esc 走 picker-cancel → 页面只放弃这段文字并 alive）。choose 时先提交文字，再 `compose()`：bg 截图 + ink
按和主进程 phys 一样的取整裁出来合成 PNG dataURL，随 done 带回 `annotated`，screenshot/tool.js 用它代替 crop（复制/钉图/翻译/保存都带画）。

## 截图翻译（tools/screenshot 的「翻译」按钮）
框选后点「翻译」或**再按一次截图快捷键**（默认 Alt+Q；它已是外壳注册的全局键，不能再临时注册，所以 run() 在 busy 时调
picker 的 `pressKey('translate')`，按钮 `keyGlobal: false` 只显示键帽；键帽取 `ctx.hotkey()` = 实际注册着的键）= 像「钉在屏幕上」一样浮成钉图，再 translate.js：OCR 复用 select-translate/ocr.js（同一个常驻进程，
临时 raw 文件名带 req 防并发撞名）→ screen-translate/layout.js 并段落 → 必应翻成中文（缓存 userData/screenshot-translate.json）。
识别预处理（终端截图实测，别随手改）：**只用英文引擎**（`ocr.recognizeRaw`，不走选字翻译的合并——中文引擎把英文读成夹汉字的乱码，
合并规则会丢掉英文引擎认对的行）；**按像素复制放大**（≤66 万像素 3 倍、≤150 万 2 倍），resize 插值会把点阵字 MAS 糊成 IIAS；
抹掉贴边 3px 内的窗口边框条 + 四周补 24px 底色（**全图众数色**，取边缘的会被白标题栏带偏成白框），否则丢首字母；
原图 / 灰度反相 / 按背景主色二值化 三遍，同一行留乱词少的，只在后两遍出现的行要求每个词都干净（挡标题栏乱码）。
二值化 = 16px 格子周围 3×3 格占比 ≥22% 的颜色都算背景、离最近背景色远的算字（普通均值自适应阈值会在红块边缘糊黑块）；
红底白字的 ERROR 只有它认得出，且小图要放大 4 倍（3 倍读成 EFROR，必应批量翻时会原样返回）。layout.js 里以 `[1]` / `-` / `1.` 开头的行不并进上一段。pin.html 按段落框原位盖译文：底色取框外一圈的众数色、字色取框内离底色最远的像素。
译文排版（pin.html 和屏幕翻译 overlay.html 同一套）：**字号不能直接拿 OCR 框高**——框贴着笔画，同一 20px 字号，
"use some" 只有 x 高 10px、"Title" 15px、"quick jumps" 20px，以前译文因此忽大忽小、最小缩到 9px。
layout.js `lineMetrics` 按有无高字母/下伸字母换算（比例 1.0/0.72/0.75/0.5，Segoe UI、Consolas 实测）出 em、基线、行中线，
block 带 lh(=em)/pitch(行距)/mid0(第一行中线)；译文 line-height = 原行距、第一行中线对齐原文第一行，
字号 em×0.95，塞不进原行数最多缩到 0.8，再不行往下多排（以前多行译文缩小后全挤在框顶，看着像挪了位置）。
分段（layout.js groupLines，BBC 首页截图实测）：① 行里带词位置 ws，词间空隙 > 0.9 字号就切开（Windows OCR 把导航栏
"Home News Sport…"认成一行，整句挤在一起）；截图翻译先 `markInkGaps` 回原图看空隙里有没有笔画，有（OCR 漏认了一个词）就不切；
屏幕翻译 ocr-worker.ps1 也输出 ws（Emit 的 -Depth 要 8）。② 并段用换算后的字号比，差 15% 以上不并（标题/正文/"2 hrs ago"）；
首行缩进容忍 1.6 字号（▶ 图标）；上一行宽 < 下一行 0.75 = 段尾；已定行距后新行远出 25% = 另一段。
③ `evenRows`：同一水平线、框高差 ≤2px 的单行块统一字号，优先取同时有高字母+下伸字母的词（小字时只有大写的 "Home" 被除以 0.72 会放大框边误差）。钉图右上角 原文/译文 切换，右键菜单 翻译成中文 / 复制译文（历史钉图也能翻）。

## 钉图选字（tools/screenshot/pin.*）
钉图显示后 pin.js `recognizeText` 在后台识别全图文字（`recognizeImageText` 导出可单测：PaddleOCR + select-translate/regions.build，
小于 40 万像素先放大 2 倍；起不来退回 Windows OCR），发 `pin-text` 给页面（坐标 = 图片像素，页面按百分比画，缩放不用重算）。
页面：按在字上拖 = 划选、**松手自动复制**（pin-copy-text → 主进程 clipboard）；按在空白处或按住 Ctrl 拖 = 移动钉图；
单击 = 词、双击 = 行、三击 = 整段（字上双击不再关钉图，空白处双击照旧关）；Ctrl+A 全选复制、Ctrl+C 再复制、Esc 先清选区再关。
右键菜单"复制全部文字"（同段按中英规则拼、段间换行）。

## 实时字幕（tools/live-caption）
点卡片开关。识别借 Windows 自带「实时辅助字幕」(LiveCaptions.exe，离线)：captions-worker.ps1 启动它、把窗口挪到屏外
+ WS_EX_TOOLWINDOW 藏起来，UIA 每 150ms 读 `CaptionsTextBlock` 全文 → tool.js 断句（一次只显示一句）→
screen-translate/translator.js 两路翻译 → overlay.html 屏幕下方双语字幕条，**固定上英下中**：
英文原声 = 原文 + →中；中文原声 = →英 + 原文；中英混说两行都翻。→中 `from:'en'`、→英 `from:'zh-Hans'`，
纯英文说完后也过一遍 →英 借它补标点/大小写（结果带汉字就丢弃，必应偶尔会把英文半句"翻"成中文）。
断句：committed 记已显示完的全文，用它的结尾在新全文里定位新说的段；句末标点 / 停顿 1.3s / 太长（38 字、14 词）/
中文后接 ≥5 个英文词 切开。停顿只标"说完"不切断，2.5s 内接着说的并回同一句（实时字幕常顿一下才吐出最后一个词）。
一句说完至少挂 1.5s（整句译文到后再挂 1.2s），下一句排队。
字幕条关闭：窗口 `setIgnoreMouseEvents(true, {forward:true})`，鼠标靠近字幕条右上角出 ×，**只有鼠标在 × 上才 `lc-interactive` 改成接鼠标**（其余照样穿透），
点 × → `lc-close` → stop() + notifyState(false)（卡片 / 托盘跟着关）。
停止 = 写 `userData/live-caption-stop-<pid>.flag`，worker 关掉自己启动的 LiveCaptions（用户原本开着的就还原位置）。
识别语言由系统实时字幕自己的设置决定。**保持简体中文模式**：它能识别中英混说（"hello，今天你要去哪"），纯英文也能认（只是不带标点）。
踩过的坑：
- **UIA `FindFirst(Descendants)` 在它的 XAML 窗口上一直抛 E_UNEXPECTED**，只能 TreeWalker 逐层找；在 RootElement 下按进程找窗口要十几秒，改用 FindWindow 类名 `LiveCaptionsDesktopWindow`。
- PowerShell 把 `$null` 传给 string 参数会变成 `""`，FindWindow 的标题要传 `[NullString]::Value`。
- worker 是 windowsHide 起的，`Start-Process LiveCaptions.exe` 不加 `-WindowStyle Normal` 会把 SW_HIDE 传过去，它起来就自己退出。
- **必应自动检测会把中英混杂句判成中文、原样返回**，所以 →中 固定 `from: 'en'`（translator.js 加了 from 参数，默认仍自动检测）。
- 一次翻译约 1 秒，回来时句子已经变长：只要是当前句的前缀就先显示（zhFor 记译文对应的原文，防旧结果盖新的），"正在说"最多 2 个请求并发。

## 视频获取 = 视频下载器（tools/video-grab → _lib/media/downloader.*，2026-10 用户要求）
点卡片开 / 关「视频下载」窗口：选保存目录、粘贴地址（多个 / 抖音分享文案都行，pickUrls 抠链接）→ 每条一行进度条。
**列表不落盘、关窗口就清空**（2026-10 用户要求）：✕ / 点卡片关 = 藏起来 + 清掉已完成 / 失败 / 取消的记录，正在下的留着照常下、重开还在。
**窗口 = 选字翻译输入台那套玻璃**（2026-10 用户要求"风格搞成一样"）：downloader.html 里 freeze.html 同一个 WebGL shader，背景不是截图而是
主窗口同一张壁纸贴图（wallpaper-bg.getVirtual，按 winPosInVirtual 的物理位置采样，主进程 move/resize 发 vd-geo；壁纸换了 5 秒内跟着换）。
置顶、不进任务栏、无边框透明，四周 PAD=32 透明边放投影（页面和 downloader.js 各有一份常量要一致），面板外鼠标穿透
（页面 mousemove 报 passthrough → setIgnoreMouseEvents(forward)）；标题栏拖动走主进程 8ms 跟鼠标，位置记 media-grab.json video.pos。
**窗口尺寸跟着面板内容走**：页面 fit() 量 .inner 高度报 bounds，变大先撑窗口再长玻璃、变小先缩玻璃 360ms 后收窗口（不然被窗口边裁掉）。
第一次显示 / 关了再开：主进程 show 后发 vd-reveal，页面播"窄条横向展开再往下拉开"（pullOpen 同款）。
「—」= 最小化成胶囊（270×56，body.compact；**别叫 body.mini，会撞上 .mini 胶囊自己的样式**，实测整个 body 被设成透明）：
还有 N 个视频在下载 + 当前那条 + 进度环 / 已全部完成（绿勾）/ 完成 x 个 y 个失败；按住拖、点一下展开。
列表按条更新（renderList，id → 元素，变了只换 innerHTML）：整个 innerHTML 重建会让每条的淡入动画随每次进度推送重来，看着一直半透明。
① 先直接下：浏览器助手连着就先发 `cookies-all` 要这个网站主域名（ext-bridge baseDomain）的全部 cookie，写成 Netscape cookies.txt
（userData/media-cookies/<id>.txt，下完删）给 yt-dlp `--cookies`——**本机浏览器的 cookie 库外部程序读不了**（Chrome/Edge 应用绑定加密，
yt-dlp --cookies-from-browser 也不行），只能靠扩展的 chrome.cookies。直接下最多并行 2 个。
② 直接下不了 → 转缓存（一次一个）。**默认走无头浏览器**（2026-10 用户要求"不要弹窗口"，_lib/media/headless.js）：用本机 Edge / Chrome
`--headless=new` 起一个独立配置（userData/headless-profile，每次起之前清掉）的实例，`--load-extension` 装 userData/**browser-ext-headless**
（和 browser-ext 同一份代码，config.js 多 `headless: true`，sw.js 报名加 `-headless` 后缀，ext-bridge 的 connectedBrowsers() 不算它、
`{ headless: true }` 才给它；它报信不写 .connected、不算"用户装了助手"），起始页开通道的 GET /blank 让 content.js 注进去报信（1.2 秒连上）。
UA 换成正常的（新无头默认带 HeadlessChrome）+ `--disable-blink-features=AutomationControlled`。登录信息：先从用户平时的浏览器 `cookies-all`
拿到再 `cookies-set` 灌进无头浏览器（实测 B 站 13/13）。无头里开页面用 `open-tab` 带 `asTab: true` = chrome.tabs.create，
**无头模式下 chrome.windows.create 带位置尺寸必报"不在屏幕内"**；用完 `close-tab`（bridge.closeOpened 按 tab/窗口分别关）。
ensure() 返回 { br, release() }，有人用着不计时，没人用了 90 秒关掉（第一版用完就计时，把正在补缓存的浏览器半路 taskkill 了）。
**无头起不来 / 20 秒没连上 / 40 秒没拿到视频 → 自动退回**用户浏览器里的助手开小窗口（没连上助手就失败）：
扩展 `open-tab` 用 chrome.windows.create 开一个 focused:false 的小窗口打开视频页（右下角；
**后台标签页里的静音视频浏览器会暂停**，所以要单独一个看得见的窗口；**窗口至少一半要在屏幕内**，放屏幕外直接报错）。
两条路都一样：等正在播的视频稳定（同一个连续 3 秒、时长 > 5 秒——抖音先放两三秒开屏短片，实测下成过 2.6 秒的竖屏片子），
页面直接放文件就带 cookie + Referer 下，否则倍速补全 → dump → mux，最后关掉。
**抖音 16 倍速几秒后会把播放器换成直接放视频文件**（MSE 那份缓存就没了，status 里 cache 消失、video.src 变成 https），
补缓存循环里连续 3 秒没缓存但有文件地址 → 停倍速、直接下那个文件（第一版在这里卡死，页面不报缓存就一直 continue）。
浏览器级命令（open-tab / close-window / close-tab / cookies-all / cookies-set）随这个浏览器任意页面的下一次报信下发（cmdQ 键 '浏览器:*'）。
content.js videoTitle 往上找 xx-title 时跳过播放器控制条 / 设置菜单里的（B 站实测拿到"优先使用播放器内置策略播放"当文件名）。
无头测试：环境变量 `TBX_HEADLESS_PORT=9350` 给无头浏览器开调试端口，scratch 里 hdiag.js 那种脚本进页面要 hook 状态 + video 元素状态；
想强制走缓存就把 ytdlp.probe 换成 reject。
藏着时后台下完弹右下角提示。**没连上助手平时不提示**（2026-10 用户实测卸了扩展照样能下，嫌那条横幅烦）：顶上「装到 Edge / Chrome」那条（ext-installer.js）
只在装上助手才解得开的失败后才出现（downloader.js helperHint：转缓存报「可能要登录」/ 没有 Edge、Chrome），清掉失败记录 / 关窗口就收起；.login:empty 隐藏。
测试：--inspect 主进程里 openDownloader，把那个 BrowserWindow 的 show 换成 showInactive、focus 换成空函数（显示但不抢用户焦点），
capturePage 截图看样子。**别用隐藏窗口截图看 CSS 动画**：隐藏窗口里动画不走，截出来每条都停在淡入第一帧。
测试前先把 toolbox-verify 的 media-grab.json video.saveDir 指到临时目录（默认存桌面，实测漏过一次存到用户桌面）。转缓存的小窗口会出现在用户屏幕右下角。

## 音频获取（tools/audio-grab，跟随网页的小部件 _lib/media/widget.*；下面「视频获取 / 音频获取」一节里小部件的部分现在只给音频用）

## 视频获取 / 音频获取（tools/video-grab、tools/audio-grab，核心在 _lib/media/）
两个开关型工具，点卡片开 / 关同一种屏幕小部件（widget.js + widget.html，mode = video/audio）：深色玻璃小卡片，置顶、focusable:false
（不抢浏览器的前台）、标题栏拖动（主进程 8ms 跟鼠标）、排除出截屏。位置 / 保存目录 / 清晰度 / 格式按 mode 记在 userData/media-grab.json。
- **跟踪页面**（browser.js）：700ms 看一次前台窗口（win32.foregroundWindow），exe 是已知浏览器（chrome/msedge/firefox/360/QQ…）就记下；
  标题变了用常驻 browser-url.ps1（UIA，带 BOM）读地址栏（Firefox 认 AutomationId `urlbar-input`，Chromium 系取第一个 Edit），
  不带协议的补 https://。前台切走（包括点小部件）保留最后一个浏览器页面。
- **直接下载**：yt-dlp（ytdlp.js）。不随工具箱带，第一次用从 GitHub 下到 userData/bin/yt-dlp.exe（约 18MB，小部件显示进度），
  每 7 天后台 `-U`。换页面自动 `-J` 解析（700ms 防抖、按 URL 缓存），视频 `-S res,vcodec:h264,acodec:m4a` 合成 mp4，
  音频 `-x` 转 mp3/m4a；进度走 `--progress-template`，成品路径走 `--print after_move:filepath`。YouTube 要 JS 运行时：
  有 node 用 node，没有借 Electron（ELECTRON_RUN_AS_NODE）。取消 = taskkill /T 自己拿到的 PID + 删这次新冒出来的 .part/.fNNN 文件。
- **下载不了 → 读页面缓存**（2026-10 用户要求：要真读缓存，不要开窗口录）。外部程序拿不到页面里 MSE 的数据，所以靠
  **浏览器助手扩展**（_lib/media/browser-ext/，MV3）：hook.js 在 MAIN world document_start 截 `SourceBuffer.appendBuffer`，
  每段复制一份留在页面内存（按 MediaSource → 轨道 → 初始化段哈希分组，切清晰度回切并回原组；上限 2.5GB）；content.js 每秒报状态、
  按 4MB 一批 base64 取数据；sw.js POST 给工具箱。工具箱侧 ext-bridge.js：HTTP 只听 127.0.0.1:17391（占用顺延 17392/17393），
  每个请求带 x-tbx 口令（网页脚本带自定义头要预检，这里不答，进不来）；回话里捎带下发命令（dump / speed / cookies / reload）。
  扩展复制到 userData/browser-ext（用户「加载解压缩的扩展」选这个目录，config.js 写口令）；**改了扩展代码要把 manifest version 加 1**，
  工具箱发现版本不同会让它 `chrome.runtime.reload()` 自己重载，重载后 onInstalled 给已开页面补注入脚本（补上的只截得到之后的缓存）。
  mse-mux.js 拼文件：fMP4 按 tfdt÷timescale+timestampOffset 排序、同一时刻去重（拖进度 / 倍速回跳会重复拉），webm 按顺序接，ffmpeg -c copy 合成。
  **自动获取（默认开，prefs.autoCache）**：yt-dlp 解析 / 下载失败且这个页面能补缓存 → 倒数 3 秒（可取消）→「获取完整缓存」
  （widget.js startFill → 每秒 fillTick：补全就自动 saveCache；倍速自己停了 / 25 秒没进展 → ≥97% 直接存，否则停下让用户选）。
  每个页面只自动来一次。还没播放也能开（hook 先静音倍速播起来，等播放器建了 MediaSource 再按缺口走）。
  **一键安装**（ext-install.ps1，UTF-8 BOM）：浏览器不许程序静默装扩展，只能替用户点。**扩展页从浏览器自己的界面开**（2026-10 用户要求"不想自己开网址"）：Edge 会把外部程序传进来的
  edge:// 地址换成新建标签页（命令行、--new-window 都一样），所以 ext-install.ps1 `OpenExtPage`：EnumWindows z 序第一个浏览器窗口（没开着就先启动）
  → UIA Invoke「新建标签页」（Edge 类名 EdgeNewTabButton，Chrome 是 TabStripControlButton 名「新标签页」）→ 地址栏 OmniboxViewViews SetFocus
  （顺带提到前台）+ ValuePattern.SetValue → **PostMessage 回车给这个浏览器窗口**（不是全局按键）。不 SetFocus 窗口不在前台，回车没反应（实测）。
  开不成报 `manual` 才退回老办法：复制地址、提示 Ctrl+L、Ctrl+V、回车。之后最多等 90 秒，等到名为「扩展/扩展程序/Extensions」的 Document 出现再接手：
  点「开发人员模式」「加载解压缩的扩展」→ 选文件夹窗口 WM_SETTEXT 路径 + 点「选择文件夹」。
  **别用 SendInput 全局模拟按键（Ctrl+T、回车）去开扩展页**：权限检查判为危险操作直接拦下，按键也可能落进用户别的窗口。
  Chrome 中文版按钮叫「开发者模式」「加载未打包的扩展程序」。
  装好连上后让扩展 focus-reload（切回原视频页并刷新），接着照常自动取缓存。实测坑（2026-10）：
  ① **别从桌面根节点 UIA FindAll 顶层窗口**：碰上卡住的窗口要等 15 秒，改 EnumWindows 只拿浏览器窗口；按钮只在那个 Document 里找（整窗口 FindAll 46 秒）。
  ② Edge 分屏 / 多页时窗口标题是「XX 和另外 1 个页面」，别按标题认扩展页。③ 选文件夹窗口在**单独的工具进程**里，按属主 = 浏览器窗口找；
  它的「文件夹:」框（ID 1152）UIA 里不可写，只能 WM_SETTEXT。④ **窗口没加载好（SHELLDLL_DefView 还没出来）就按确定，它会卡死，之后怎么按都没反应**；
  路径只填一次、确定按两下（第一下进入文件夹、第二下选中），每次都重填会一直"进入"。⑤ 路径不对会一按弹一个「找不到」提示框在屏幕中间，检测到就关掉并停。
  测试：起一个屏外独立配置的 Edge / Chrome，把脚本复制一份、Pids 改成只认测试配置的进程（不然会在用户自己的浏览器里开标签页）；
  选文件夹窗口会出现在用户屏幕上，失败时脚本 finally 发 WM_CLOSE 收掉。装过的扩展 chrome.management.uninstall 要用户手势，重测换新配置目录。
  小部件装助手 / 等连上期间（ext-installing / ext-setup）锁住页面跟踪（locked），不然切到扩展页就把进度冲成「不是普通网页」。
  **抖音实测（2026-10）的两个坑**：① 页面加载时清掉所有定时器（反调试），hook.js 自己的 setInterval 一死，状态停在"0 缓存"、倍速也不动；
  所以节拍由 sw.js 每秒给各页面的长连接发 tick → content.js → hook.js tick()，网页里不留定时器。
  ② 信息流一页好几个播放器（预加载下一个），正在看的那个时而是 MSE（blob:）、时而直接 `<video src=https://…douyinvod…>`：
  hook 截 URL.createObjectURL 记下 MediaSource ↔ 元素，status 里每个 MediaSource 带 main（挂在屏幕上露出最大、正在播的那个元素上）/ attached，
  时长取元素的（MediaSource.duration 会被设得很大）；ext-bridge.summarize 优先 main，**正在看的是文件地址且缓存不属于它 → 丢掉缓存走直接下载**
  （带 cookie + Referer 交给 yt-dlp，9 分钟 141MB 约 15 秒）。
  **文件名 = 视频标题**：信息流页面（抖音精选 / 推荐）的标签页标题是整站名，所以 **content.js** videoTitle 取标题
  （mediaSession 标题 → 抖音 `[data-e2e="feed-active-video"] [data-e2e="video-desc"]` → 从主视频元素往外 10 层找
  data-e2e video-desc / *title / *desc → h1 → 类名含 title/desc，4~300 字、看得见），覆盖进 status.media.video.title。
  **放 content.js 不放 hook.js**：扩展升级后 content.js 会重新注入，hook.js 是页面里先装的那份一直顶着（有缓存数据换不掉），
  逻辑放 hook 里要等用户刷新页面才生效（2026-10 实测升级后文件名还是整站名）。hook.js 改动同理：用户要刷新页面才吃到。
  widget.js niceTitle 去掉末尾「展开 / 收起」、话题标签（#xxx）和网站后缀（ - 抖音、_哔哩哔哩_bilibili…）。优先级：yt-dlp 标题 > 视频说明 > 标签页标题。
  **按浏览器分别判断助手**：sw.js 报 brand（Edge / Chrome / Brave / Opera），ext-bridge 的 tabId 一律是 '浏览器|编号'（各浏览器标签页编号会撞），
  browserState(浏览器) = connected（5 秒内报过信）/ installed（扫 %LOCALAPPDATA% 下该浏览器各配置的 Secure Preferences，
  解压扩展的 path 记在 extensions.settings 里，JSON 转义的反斜杠）/ missing → 小部件提示「给 Chrome 安装浏览器助手」并打开那个浏览器的扩展页。
  「倍速缓存」= 静音 16 倍速从最早缺口播（**缺口取画面、声音两条轨道里最早的**——实测 B 站倍速时声音会漏一段 10 秒）；
  **别播到结尾**：B 站 ended 就连播下一个整页换掉，16 倍速一秒走 16 秒，所以挂 timeupdate：最后 8 秒降 1 倍速、离结尾 1.2 秒暂停。
  MediaSource.duration 常比数据长 1 秒多，差 max(1.5s, 0.5%) 以内算缓存完整。页面直接放文件（`<video src=xx.mp4>`）→ 扩展取 cookie + 来源页交给 yt-dlp。
  Firefox 不支持（Chromium 系才行）。**最后的退路才是录制**：视频 = 框选层框出画面 recorder.startRecording 带电脑声音；
  音频 = audio-rec.js 直接录 loopback 成 mp3。loopback 全局只有一路：录屏 / 录动图正在录时开录音会把声音抢过来。
- 下不了的情况：要登录 / 会员的清晰度（Chrome/Edge 的 cookie 有应用绑定加密，yt-dlp 读不了）、DRM（Netflix 等）、直播（只能录）。
- 验证：小部件靠前台窗口识别页面，自动化测试别抢用户前台——在 `--inspect` 主进程里把 win32.foregroundWindow 换成固定 hwnd、
  删掉 browser/ytdlp/widget 的 require 缓存再 openWidget；测试用 Edge 开独立 --user-data-dir + --remote-debugging-port 控标签页
  （新配置的 Edge 会自己弹 ChatGPT / 同步页抢成当前标签）。
  扩展测试：测试 Edge 加 `--load-extension=<toolbox-verify\browser-ext> --disable-features=DisableLoadExtensionCommandLineSwitch,CalculateNativeWinOcclusion
  --window-position=-2600,0 --mute-audio`（Edge 155 仍认 --load-extension；放屏外不抢屏、关掉遮挡计算视频才照常放）。测试档案路径太长，删要 `rd /s /q "\\?\<路径>"`。
