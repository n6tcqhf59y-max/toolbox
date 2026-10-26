# 选字翻译的 OCR 工作进程（常驻，按需识别一整张冻结的屏幕截图）。
#
# 和屏幕翻译的 ocr-worker.ps1 不同：这里不截屏，识别主进程给的原始像素文件；
# 输出到"词"一级的框（划选要精确到词），并且中英两个识别引擎各跑一遍，由 JS 侧合并。
#
# 协议（每行一条 UTF-8）：
#   stdout → {"t":"ready","langs":["en-US","zh-Hans-CN"]}
#            {"t":"ocr","req":k,"ms":..,"res":[{"lang":"en","lines":[{"s":..,"words":[{"s","x","y","w","h"}]}]}, ...]}
#            {"t":"err","req":k,"msg":...}
#   stdin  ← "ocr <req> <W> <H> <rawBGRA文件路径>"      路径放最后，可以含空格
#            "quit"

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, [Type]$t) {
    $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op))
    $null = $task.Wait(-1)
    $task.Result
}
function Emit($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8)); [Console]::Out.Flush() }

$engines = @()
foreach ($tag in @('en-US', 'zh-Hans-CN', 'zh-Hans')) {
    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($tag))
    if ($null -ne $e) {
        $short = if ($tag -like 'zh*') { 'zh' } else { 'en' }
        if (-not ($engines | Where-Object { $_.lang -eq $short })) { $engines += , @{ lang = $short; engine = $e; tag = $tag } }
    }
}
if ($engines.Count -eq 0) {
    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -ne $e) { $engines += , @{ lang = 'profile'; engine = $e; tag = 'profile' } }
}
if ($engines.Count -eq 0) { Emit @{ t = 'err'; req = 0; msg = '本机没有可用的 OCR 识别语言包' }; exit 2 }
Emit @{ t = 'ready'; langs = @($engines | ForEach-Object { $_.tag }) }

$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
while ($true) {
    $cmd = $stdin.ReadLine()
    if ($null -eq $cmd -or $cmd -eq 'quit') { exit 0 }
    $p = $cmd.Split(' ', 5)
    if ($p[0] -ne 'ocr') { continue }
    $req = [int]$p[1]
    try {
        $t0 = [Environment]::TickCount
        $W = [int]$p[2]; $H = [int]$p[3]
        $bytes = [System.IO.File]::ReadAllBytes($p[4])
        $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes)
        $sb = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $W, $H)
        $out = @()
        foreach ($en in $engines) {
            $res = Await ($en.engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
            $lines = @()
            foreach ($ln in $res.Lines) {
                $words = @()
                foreach ($w in $ln.Words) {
                    $r = $w.BoundingRect
                    $words += , @{ s = $w.Text; x = [int]$r.X; y = [int]$r.Y; w = [int][Math]::Ceiling($r.Width); h = [int][Math]::Ceiling($r.Height) }
                }
                if ($words.Count) { $lines += , @{ s = $ln.Text; words = $words } }
            }
            $out += , @{ lang = $en.lang; lines = $lines }
        }
        $sb.Dispose()
        Emit @{ t = 'ocr'; req = $req; ms = [Environment]::TickCount - $t0; res = $out }
    } catch {
        Emit @{ t = 'err'; req = $req; msg = "$($_.Exception.Message)" }
    }
}
