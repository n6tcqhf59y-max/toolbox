@echo off
rem Keep this file ASCII-only with CRLF line endings: cmd parses .bat in the ANSI codepage,
rem and UTF-8 Chinese text makes it split lines at the wrong byte offsets.
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [ERROR] node_modules\electron not found. Run "npm install" in this folder first.
  pause
  exit /b 1
)
rem Toolbox.exe = rebranded electron.exe (scripts/brand-dev-exe.js); fall back to the stock binary
set "EXE=node_modules\electron\dist\Toolbox.exe"
if not exist "%EXE%" set "EXE=node_modules\electron\dist\electron.exe"
echo Starting Toolbox ...
"%EXE%" .
if errorlevel 1 (
  echo.
  echo [ERROR] Toolbox exited with code %errorlevel%
  pause
)
