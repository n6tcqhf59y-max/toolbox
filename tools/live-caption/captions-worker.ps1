# 实时字幕读取器（常驻）：借 Windows 自带的「实时辅助字幕」(LiveCaptions.exe) 离线识别电脑正在播放的声音，
# 用 UI Automation 读它的字幕文本，变了就往 stdout 写一行 JSON。
#   {"type":"ready","launched":true,"pid":123}     找到字幕窗口（launched = 是我们启动的）
#   {"type":"text","text":"..."}                   字幕全文（多行，最新的在最后）
#   {"type":"status","text":"..."}                 还没出字幕时它显示的提示（比如"已准备好在 xx 中显示实时字幕"）
#   {"type":"error","text":"..."}
# 系统字幕窗口会被挪到屏幕外并从任务栏/Alt+Tab 里藏起来（它还在跑，只是看不见）。
# 停止：调用方创建 $env:LC_STOP_FLAG 这个文件 → 还原窗口（不是我们启动的）或关掉它（是我们启动的）后退出。
# 注意：本文件必须带 UTF-8 BOM（PowerShell 5.1 会把无 BOM 的 UTF-8 当 GBK 读）。

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LcWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
}
'@
[void][LcWin]::SetProcessDpiAwarenessContext([IntPtr]-4)

function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }

$A = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]

$launched = $false
$hwnd = [IntPtr]::Zero
$win = $null
$orig = New-Object LcWin+RECT
$origEx = [IntPtr]::Zero

# 确保实时辅助字幕在跑、拿到它的窗口。它偶尔会自己退出或换成新进程，所以随时可能再调一次。
function Attach {
  if (-not (Get-Process LiveCaptions -ErrorAction SilentlyContinue)) {
    # 显式 -WindowStyle Normal：本脚本是 windowsHide 起的，不写的话 SW_HIDE 会传给它，它起来就自己退出
    try { [void](Start-Process "$env:WINDIR\System32\LiveCaptions.exe" -WindowStyle Normal -PassThru); $script:launched = $true }
    catch { Emit @{ type = 'error'; text = '启动实时辅助字幕失败：' + $_.Exception.Message }; exit 1 }
  }
  # 直接按类名 FindWindow 拿句柄（用 UIA 在所有顶层窗口里 FindFirst 要十几秒）。
  # 标题必须传 [NullString]::Value：PowerShell 会把 $null 转成 "" 传给 string 参数，那样就只匹配空标题
  $h = [IntPtr]::Zero
  for ($i = 0; $i -lt 60 -and $h -eq [IntPtr]::Zero; $i++) {
    $h = [LcWin]::FindWindow('LiveCaptionsDesktopWindow', [NullString]::Value)
    if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 250 }
  }
  if ($h -eq [IntPtr]::Zero) { Emit @{ type = 'error'; text = '找不到实时辅助字幕窗口' }; exit 1 }
  $script:hwnd = $h
  $script:win = $A::FromHandle($h)
  $script:tb = $null
  # 藏起来之前记下原样（只记第一次的：后面重连到的是我们自己藏过的）
  if ($script:origEx -eq [IntPtr]::Zero) {
    [void][LcWin]::GetWindowRect($h, [ref]$script:orig)
    $script:origEx = [LcWin]::GetWindowLongPtr($h, -20)
  }
  Hide-Captions
}

# 藏起来：挪到所有屏幕之外 + WS_EX_TOOLWINDOW（不进任务栏 / Alt+Tab）。停止时还原。
function Hide-Captions {
  [void][LcWin]::SetWindowLongPtr($hwnd, -20, [IntPtr]($origEx.ToInt64() -bor 0x80))
  # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
  [void][LcWin]::SetWindowPos($hwnd, [IntPtr]::Zero, -30000, -30000, 0, 0, 0x0001 -bor 0x0004 -bor 0x0010)
}
function Restore-Captions {
  [void][LcWin]::SetWindowLongPtr($hwnd, -20, $origEx)
  [void][LcWin]::SetWindowPos($hwnd, [IntPtr]::Zero, $orig.L, $orig.T, 0, 0, 0x0001 -bor 0x0004 -bor 0x0010)
}

Attach
Emit @{ type = 'ready'; launched = $launched }

# FindFirst(Descendants) 在这个 XAML 窗口上会一直抛 E_UNEXPECTED，只能用 TreeWalker 逐层找
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function Find-ById($root, $id, $depth = 0) {
  if ($depth -gt 8) { return $null }
  try { $c = $walker.GetFirstChild($root) } catch { return $null }
  while ($c) {
    try { if ($c.Current.AutomationId -eq $id) { return $c } } catch {}
    $hit = Find-ById $c $id ($depth + 1)
    if ($hit) { return $hit }
    try { $c = $walker.GetNextSibling($c) } catch { $c = $null }
  }
  return $null
}
$tb = $null
$last = $null
$lastStatus = $null
$tick = 0
$reattach = 0
while ($true) {
  if ($env:LC_STOP_FLAG -and (Test-Path $env:LC_STOP_FLAG)) { break }
  if (-not [LcWin]::IsWindow($hwnd)) {
    # 窗口没了：给它 3 秒自己回来（换进程），不回来就重新拉起；短时间里反复没了才算真被关掉
    $reattach++
    if ($reattach -gt 3) { Emit @{ type = 'error'; text = '实时辅助字幕被关掉了' }; exit 2 }
    Emit @{ type = 'status'; text = '实时辅助字幕重连中…' }
    Start-Sleep -Milliseconds 3000
    Attach
    continue
  }
  $tick++
  # 用户手动把它挪回来 / 它自己复位了：每 2 秒校一次位置
  if ($tick % 13 -eq 0) {
    $r = New-Object LcWin+RECT
    if ([LcWin]::GetWindowRect($hwnd, [ref]$r) -and $r.L -gt -20000) { Hide-Captions }
  }
  try {
    if (-not $tb) { $tb = Find-ById $win 'CaptionsTextBlock' }
    if ($tb) {
      $t = $tb.Current.Name
      if ($t -ne $last) { $last = $t; $reattach = 0; Emit @{ type = 'text'; text = $t } }
    } else {
      $rd = Find-ById $win 'ReadyToCaptionTextBlock'
      if ($rd) { $s = $rd.Current.Name; if ($s -ne $lastStatus) { $lastStatus = $s; Emit @{ type = 'status'; text = $s } } }
    }
  } catch { $tb = $null }
  Start-Sleep -Milliseconds 150
}

if ($launched) { Get-Process LiveCaptions -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue } else { Restore-Captions }
exit 0
