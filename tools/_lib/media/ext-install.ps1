# 替用户把浏览器助手装进 Edge / Chrome：浏览器不允许程序悄悄装扩展（只认用户在扩展页点「加载解压缩的扩展」），
# 所以这里用 UI Automation 代替用户点：等扩展页出现 → 打开「开发人员模式」→ 点「加载解压缩的扩展」→ 在选文件夹窗口填路径、点「选择文件夹」。
# 扩展页：Edge 会把外部程序传进来的 edge:// 地址换成新建标签页（实测，命令行 / --new-window 都一样），
# 所以从浏览器自己的界面开（OpenExtPage）：UIA 点最前面那个浏览器窗口的「新建标签页」→ 聚焦地址栏、ValuePattern 填地址 →
# PostMessage 回车给这个浏览器窗口（只发给它，不是全局模拟按键，落不到别的窗口）。新开标签页，不动用户正在看的页面。
# 开不成（找不到按钮、窗口抢不到前台）就报 manual，界面退回「地址已复制，请粘贴回车」，这里接着最多等 90 秒。
# 参数走环境变量（-File 传中文路径怕被代码页搅乱）：TBX_EXE = msedge.exe / chrome.exe，TBX_DIR = 扩展目录，TBX_URL = 扩展页地址。
# stdout 每行一个 JSON：{"step":"opening"|"manual"|"page"|"devmode"|"dialog"} 进度，最后 {"ok":true} 或 {"ok":false,"error":"..."}。
# 注意：此文件必须带 UTF-8 BOM（PowerShell 5.1 把无 BOM 的 UTF-8 当 GBK 读）。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
# 选文件夹窗口不在浏览器主进程里（Chromium 把文件对话框放在单独的工具进程），只能按"属主窗口 = 浏览器窗口"找
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class TbxWin {
  delegate bool CB(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(CB cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, CB cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  // 「文件夹:」框是 ID 1152 的 Edit（UIA 里它没有可写的 Value，只能发 WM_SETTEXT）
  public static bool SetFolderText(IntPtr dlg, string text) {
    IntPtr edit = IntPtr.Zero;
    EnumChildWindows(dlg, (h, l) => {
      var c = new StringBuilder(32); GetClassName(h, c, 32);
      if (GetDlgCtrlID(h) == 1152 && c.ToString() == "Edit") { edit = h; return false; }
      return true;
    }, IntPtr.Zero);
    if (edit == IntPtr.Zero) return false;
    SendMessage(edit, 0x000C, IntPtr.Zero, text);   // WM_SETTEXT
    return true;
  }
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  // 回车只发给这个浏览器窗口（Chromium 交给当前有焦点的控件 = 刚聚焦的地址栏）
  public static void Enter(IntPtr h) {
    PostMessage(h, 0x0100, (IntPtr)0x0D, (IntPtr)0x001C0001);   // WM_KEYDOWN VK_RETURN
    PostMessage(h, 0x0101, (IntPtr)0x0D, unchecked((IntPtr)(int)0xC01C0001));   // WM_KEYUP
  }
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  // 浏览器的主窗口（可见、有标题的 Chrome_WidgetWin_1）。不用 UIA 从桌面根节点列：
  // 根节点 FindAll 要挨个问所有顶层窗口，碰上一个卡住的窗口就等十几秒
  public static IntPtr[] BrowserWindows(int[] pids) {
    var list = new System.Collections.Generic.List<IntPtr>();
    var set = new System.Collections.Generic.HashSet<int>(pids);
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!set.Contains((int)pid) || !IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() == "Chrome_WidgetWin_1") list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
  static IntPtr Child(IntPtr dlg, Func<IntPtr, string, bool> pred) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(dlg, (h, l) => {
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (pred(h, c.ToString())) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // 窗口里的文件夹列表（SHELLDLL_DefView）出来了才算加载好。没加载好就按「选择文件夹」，
  // 这个窗口会卡在半截状态，之后再怎么按都没反应（实测）
  public static bool Ready(IntPtr dlg) { return Child(dlg, (h, c) => c == "SHELLDLL_DefView" && IsWindowVisible(h)) != IntPtr.Zero; }
  // 点「选择文件夹」按钮（ID 1）：发 BM_CLICK 给按钮本身，和用户点一样
  public static bool ClickOk(IntPtr dlg) {
    IntPtr b = Child(dlg, (h, c) => GetDlgCtrlID(h) == 1 && c == "Button");
    if (b == IntPtr.Zero) return false;
    PostMessage(b, 0x00F5, IntPtr.Zero, IntPtr.Zero);   // BM_CLICK
    return true;
  }
  public static IntPtr FindDialog(IntPtr owner) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var c = new StringBuilder(64); GetClassName(h, c, 64);
      if (c.ToString() == "#32770" && GetWindow(h, 4) == owner && IsWindowVisible(h)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@

$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$CT = [System.Windows.Automation.ControlType]
$t0 = Get-Date
function Say($o) { $o.ms = [int]((Get-Date) - $t0).TotalMilliseconds; [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
function Prop($p, $v) { New-Object System.Windows.Automation.PropertyCondition($p, $v) }
function Fail($msg) { Say @{ ok = $false; error = $msg }; throw 'tbx-done' }
$script:dlgHandle = $null; $owner = [IntPtr]::Zero

$exe = $env:TBX_EXE; $dir = $env:TBX_DIR; $url = $env:TBX_URL
$pname = [IO.Path]::GetFileNameWithoutExtension($exe)
function Pids { @(Get-Process $pname -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) }

try {
  if (-not (Test-Path -LiteralPath (Join-Path $dir 'manifest.json'))) { Fail ('助手目录不对：' + $dir) }
  # 1. 等用户打开扩展页。不按窗口标题认：Edge 分屏 / 多选标签时标题是
  #    「XX 和另外 1 个页面 - …」，所以在每个浏览器窗口里找名字叫「扩展」的网页（Document）
  # 之后只在这个 Document 里找按钮：整个窗口连浏览器外壳一起 FindAll 要几十秒，Document 里只要几十毫秒
  $win = $null; $doc = $null
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  # 只往下找到 Document 为止，不钻进网页内容（用户其它标签页的网页可能很大）
  function FindExtDoc($el, $depth) {
    $c = $walker.GetFirstChild($el)
    while ($c) {
      if ($c.Current.ControlType -eq $CT::Document) {
        if ($c.Current.Name -match '^(扩展|扩展程序|Extensions)$') { return $c }
      } elseif ($depth -lt 14) {
        $r = FindExtDoc $c ($depth + 1)
        if ($r) { return $r }
      }
      $c = $walker.GetNextSibling($c)
    }
    return $null
  }
  function FindAnyExtDoc {
    foreach ($h in [TbxWin]::BrowserWindows([int[]]@(Pids))) {
      $w = $A::FromHandle($h)
      $d = FindExtDoc $w 0
      if ($d) { return @($w, $d) }
    }
    return $null
  }
  # 替用户开扩展页。窗口按 EnumWindows 的 z 序，第一个就是最近用过的那个；浏览器没开着就先启动它
  function OpenExtPage {
    $hs = [TbxWin]::BrowserWindows([int[]]@(Pids))
    if (-not $hs.Count) {
      try { Start-Process $exe | Out-Null } catch { return $false }
      $end = (Get-Date).AddSeconds(15)
      while (-not $hs.Count -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 500; $hs = [TbxWin]::BrowserWindows([int[]]@(Pids)) }
      if (-not $hs.Count) { return $false }
      Start-Sleep -Milliseconds 1500
    }
    $h = $hs[0]
    if ([TbxWin]::IsIconic($h)) { [void][TbxWin]::ShowWindow($h, 9); Start-Sleep -Milliseconds 300 }   # SW_RESTORE
    $w = $A::FromHandle($h)
    # Edge: EdgeNewTabButton，Chrome: NewTabButton（按名字兜底）
    $nt = $null
    foreach ($e in $w.FindAll($TS::Descendants, (Prop $A::ControlTypeProperty $CT::Button))) {
      if ($e.Current.ClassName -match 'NewTabButton$' -or $e.Current.Name -match '^(新建标签页|新标签页|打开新的标签页|New tab|New Tab)$') { $nt = $e; break }
    }
    if (-not $nt) { return $false }
    $nt.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Start-Sleep -Milliseconds 700
    $omni = $w.FindFirst($TS::Descendants, (Prop $A::ClassNameProperty 'OmniboxViewViews'))
    if (-not $omni) { return $false }
    $omni.SetFocus()   # 顺带把浏览器窗口提到前台（用户刚点了"安装"，本来就要去浏览器里看）
    Start-Sleep -Milliseconds 200
    $omni.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($url)
    Start-Sleep -Milliseconds 150
    [TbxWin]::Enter($h)
    return $true
  }
  $found = FindAnyExtDoc
  if (-not $found -and $url) {
    Say @{ step = 'opening' }
    $ok = $false
    try { $ok = OpenExtPage } catch { $ok = $false }
    if ($ok) {
      $end = (Get-Date).AddSeconds(6)
      while (-not $found -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 400; $found = FindAnyExtDoc }
    }
    if (-not $found) { Say @{ step = 'manual' } }
  }
  if ($found) { $win = $found[0]; $doc = $found[1] }
  $end = (Get-Date).AddSeconds(90)
  while (-not $doc -and (Get-Date) -lt $end) {
    Start-Sleep -Milliseconds 400
    foreach ($h in [TbxWin]::BrowserWindows([int[]]@(Pids))) {
      $w = $A::FromHandle($h)
      $d = FindExtDoc $w 0
      if ($d) { $win = $w; $doc = $d; break }
    }
  }
  if (-not $doc) { Fail '没等到扩展页打开' }
  Say @{ step = 'page' }
  $btnCond = New-Object System.Windows.Automation.OrCondition((Prop $A::ControlTypeProperty $CT::Button), (Prop $A::ControlTypeProperty $CT::CheckBox))
  function FindNamed($re, $sec) {
    $end = (Get-Date).AddSeconds($sec)
    do {
      foreach ($e in $doc.FindAll($TS::Descendants, $btnCond)) { if ($e.Current.Name -match $re) { return $e } }
      Start-Sleep -Milliseconds 400
    } while ((Get-Date) -lt $end)
    return $null
  }
  function Press($e) {
    $ip = $null
    if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); return }
    $tp = $null
    if ($e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $tp.Toggle(); return }
    throw '按钮点不了'
  }

  # 2. 开发人员模式（已经开着就不动）
  $dev = FindNamed '开发人员模式|开发者模式|Developer mode' 10
  if (-not $dev) { Fail '扩展页上没找到「开发人员模式」开关' }
  $tp = $null
  if ($dev.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
    if ($tp.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { $tp.Toggle() }
  } else { Press $dev }
  Say @{ step = 'devmode' }

  # 3. 加载解压缩的扩展 → 弹出选文件夹窗口（#32770，属主是浏览器窗口）
  $load = FindNamed '加载解压缩的扩展|加载已解压的扩展程序|加载未打包的扩展程序|Load unpacked' 8
  if (-not $load) { Fail '没找到「加载解压缩的扩展」按钮' }
  $owner = [IntPtr]$win.Current.NativeWindowHandle
  $hd = [TbxWin]::FindDialog($owner)
  if ($hd -eq [IntPtr]::Zero) { Press $load }   # 上次失败留下的窗口还开着就直接用它，别再弹一个
  $end = (Get-Date).AddSeconds(10)
  while ($hd -eq [IntPtr]::Zero -and (Get-Date) -lt $end) {
    Start-Sleep -Milliseconds 300
    $hd = [TbxWin]::FindDialog($owner)
  }
  if ($hd -eq [IntPtr]::Zero) { Fail '选文件夹的窗口没弹出来' }
  $script:dlgHandle = $hd
  Say @{ step = 'dialog' }

  # 4. 等窗口加载好 → 「文件夹:」框填完整路径 → 点「选择文件夹」：第一下只是"进入这个文件夹"，再点才是选中它。
  #    路径只填一次——每次都重填会一直在"进入"，永远选不上（实测）
  $end = (Get-Date).AddSeconds(10)
  while (-not [TbxWin]::Ready($hd) -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 200 }
  if (-not [TbxWin]::Ready($hd)) { Fail '选文件夹的窗口一直没加载好' }
  Start-Sleep -Milliseconds 600
  if (-not [TbxWin]::SetFolderText($hd, $dir)) { Fail '选文件夹窗口里没找到路径框' }
  Start-Sleep -Milliseconds 200
  for ($i = 0; $i -lt 6; $i++) {
    if (-not [TbxWin]::ClickOk($hd)) { Fail '没找到「选择文件夹」按钮' }
    Start-Sleep -Milliseconds 1000
    # 路径不对时它会弹「找不到…」提示框（属主是选文件夹窗口）：关掉、别再按，不然一按一个弹在用户屏幕中间
    $mb = [TbxWin]::FindDialog($hd)
    if ($mb -ne [IntPtr]::Zero) { [void][TbxWin]::PostMessage($mb, 0x10, [IntPtr]::Zero, [IntPtr]::Zero); Fail '选文件夹窗口报错（路径不对？）' }
    if ([TbxWin]::FindDialog($owner) -ne $script:dlgHandle) { Say @{ ok = $true; tries = $i + 1 }; $script:dlgHandle = $null; return }
  }
  Fail '选文件夹的窗口一直没关'
} catch {
  if ($_.Exception.Message -ne 'tbx-done') { Say @{ ok = $false; error = $_.Exception.Message } }
} finally {
  # 失败时别把选文件夹窗口留在用户屏幕上（WM_CLOSE = 取消）
  if ($script:dlgHandle -and [TbxWin]::FindDialog($owner) -eq $script:dlgHandle) { [void][TbxWin]::PostMessage($script:dlgHandle, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
}
