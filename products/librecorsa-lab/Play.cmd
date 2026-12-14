@echo off
setlocal
cd /d "%~dp0"
where node.exe >NUL 2>NUL
if errorlevel 1 (
  echo Install Node.js 22 or newer, then open this file again.
  pause
  exit /b 1
)
node preview.mjs 0 --open
if errorlevel 1 pause
