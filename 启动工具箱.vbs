' Launch Toolbox without a console window: run node_modules electron.exe hidden (0), don't wait.
' Keep this file ASCII-only: wscript reads .vbs as ANSI (GBK), so all paths are derived from the script's own location.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
' Toolbox.exe = electron.exe rebranded by scripts/brand-dev-exe.js (Task Manager shows the toolbox icon/name).
' Fall back to the stock binary if branding never ran.
exe = dir & "\node_modules\electron\dist\Toolbox.exe"
If Not fso.FileExists(exe) Then exe = dir & "\node_modules\electron\dist\electron.exe"
If Not fso.FileExists(exe) Then
  MsgBox "electron not found: " & exe & vbCrLf & "Run npm install in this folder first.", 16, "Toolbox"
  WScript.Quit 1
End If
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = dir
sh.Run """" & exe & """ """ & dir & """", 0, False
