@echo off
setlocal
cd /d "%~dp0"
node -e "const [m,n]=process.versions.node.split('.').map(Number); process.exit(Number(m<24||(m===24&&n<6)))" >nul 2>&1
if errorlevel 1 (
  echo Caeiro needs Node.js 24.6 or newer on PATH.
  pause
  exit /b 1
)
set "CAEIRO_DATABASE=%CD%\data\demo.sqlite"
set "CAEIRO_ENGINE="
set "CAEIRO_PORT=0"
echo Starting Caeiro demo. Keep this window open. Press Ctrl+C to stop.
node gateway/server.ts demo --open
if errorlevel 1 pause
endlocal
