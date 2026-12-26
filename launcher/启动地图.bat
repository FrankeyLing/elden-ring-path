@echo off
setlocal
set "mode="
if /i "%~1"=="--no-browser" set "mode=-NoBrowser"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -File "%~dp0serve.ps1" -ListDigest LIST_SHA256 %mode%
set "result=%errorlevel%"
if not defined mode if not "%result%"=="0" pause
exit /b %result%
