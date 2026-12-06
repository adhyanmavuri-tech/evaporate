@echo off
cd /d "%~dp0"
if not exist helper\bin\groundctl.exe (echo The helper program is not built yet. Double-click install.bat first. & pause & exit /b 1)
if not exist logs mkdir logs
echo Looking at your sim. This only reads: nothing in the sim is changed.
echo Keep the sim open with a flight loaded and parked (wait until you can look around the cockpit), and do not fly meanwhile.
echo It takes a few minutes at most, and the sim may stutter a little meanwhile.
echo.
helper\bin\groundctl.exe scan > logs\sim-scan.txt
if errorlevel 1 (
  echo.
  type logs\sim-scan.txt
  del logs\sim-scan.txt
  echo.
  echo The scan did not run. If the message above says the sim is not running, start the sim, load a flight, wait until you can look around the cockpit and try again.
  echo If it says "unknown command", double-click install.bat first: it builds the current helper program.
  pause
  exit /b 1
)
echo.
echo Done. The result is in logs\sim-scan.txt in this folder. It has no folder names, user name or e-mail in it.
echo Now double-click bug-report.bat: it puts the scan into the bug file. Or paste the text of logs\sim-scan.txt where you reported the problem.
pause
