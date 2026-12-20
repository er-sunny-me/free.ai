@echo off
rem ---------------------------------------------------------------
rem  One-click launcher (Windows)
rem    Double-click        -> local mode, opens the WebUI in browser
rem    start.cmd server    -> server mode (LAN / remote machines)
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js not found. Install it from https://nodejs.org
  echo.
  pause
  exit /b 1
)

if /i "%~1"=="server" (
  node gateway.js --server
) else (
  node gateway.js --open
)

pause
