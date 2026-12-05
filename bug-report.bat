@echo off
cd /d "%~dp0"
rem Evaporate brings its own Node.js in the node folder. Without that folder, the Node.js installed on this PC is used.
set "EVAP_NODE=node"
if exist "%~dp0node\node.exe" set "EVAP_NODE=%~dp0node\node.exe"
ver >nul
if "%EVAP_NODE%"=="node" where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo Node.js was not found. Evaporate needs Node.js 24 or newer. It comes with its own
  echo copy in the node folder next to this file, and that folder is missing here.
  echo.
  echo   - Unzip the whole download again, into a folder of its own, and try again.
  echo   - Or install Node.js yourself from https://nodejs.org, normal installer,
  echo     default options. Installed it a moment ago? Restart the PC, or sign out
  echo     and back in, so Windows can find it. Then double-click this file again.
  echo.
  pause
  exit /b 1
)
rem the exit code below is not 0 when Node is older than 24. call keeps this working when node is a .cmd file.
call "%EVAP_NODE%" -e "process.exit(Math.max(0,24-parseInt(process.versions.node)))" >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  call "%EVAP_NODE%" -p "'The Node.js on this PC is v' + process.versions.node + '.'"
  echo Evaporate needs Node.js 24 or newer.
  echo.
  echo Install the newest version from https://nodejs.org, normal installer, default
  echo options. If this window still shows the old version afterwards, restart the
  echo PC, or sign out and back in. Then double-click this file again.
  echo.
  pause
  exit /b 1
)
set "WHAT="
set /p "WHAT=What went wrong, in a few words: "
if not defined WHAT (echo You did not type anything, so no file was made. & pause & exit /b 1)
set "WHAT=%WHAT:"='%"
"%EVAP_NODE%" tools\bug-report.ts "%WHAT%"
pause
