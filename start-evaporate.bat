@echo off
cd /d "%~dp0"
rem Starts Evaporate by hand, the way the sim starts it: in the background, with no window. Use it when the tablet says
rem that Evaporate is not running (it normally starts with the sim). Evaporate waits for the sim and the flight.
set "EVAP_NODE=node"
if exist "%~dp0node\node.exe" set "EVAP_NODE=%~dp0node\node.exe"
"%EVAP_NODE%" tools\launch.cjs --by-hand
if %errorlevel% neq 0 (
  echo.
  echo Evaporate could not start. The last lines of logs\evaporate-run.log say why.
  echo If the node folder next to this file is missing, unzip the whole download again, or install
  echo Node.js 24 or newer from https://nodejs.org with the normal installer and default options.
  echo.
  pause
  exit /b 1
)
echo Evaporate is starting in the background. You can close this window.
timeout /t 4 >nul
