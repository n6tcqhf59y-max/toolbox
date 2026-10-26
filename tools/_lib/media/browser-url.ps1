# 常驻：读浏览器当前标签页的地址。stdin 每行一个窗口句柄（十进制），stdout 每行回一个 JSON：
#   {"hwnd":123,"url":"https://...","ok":true} / {"hwnd":123,"ok":false,"error":"..."}
# 地址栏走 UI Automation：Chrome / Edge / Firefox 的地址栏都是 ControlType.Edit，取 ValuePattern 的值。
# 不显示时地址栏常把 https:// 藏起来，由调用方补。
# 注意：此文件必须带 UTF-8 BOM（PowerShell 5.1 把无 BOM 的 UTF-8 当 GBK 读）。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$editCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)

function Get-Url([IntPtr]$h) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  # Firefox 的地址栏有固定 AutomationId；Chromium 系取第一个可读值的 Edit（地址栏在网页内容之前）
  $ff = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'urlbar-input')))
  $cands = @()
  if ($ff) { $cands += $ff }
  $first = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCond)
  if ($first) { $cands += $first }
  foreach ($e in $cands) {
    $vp = $null
    if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $v = $vp.Current.Value
      if ($v) { return $v }
    }
  }
  return $null
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $res = @{ hwnd = $line; ok = $false }
  try {
    $u = Get-Url ([IntPtr][long]$line)
    if ($u) { $res.ok = $true; $res.url = $u } else { $res.error = 'no-edit' }
  } catch { $res.error = $_.Exception.Message }
  [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
