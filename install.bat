@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Install Node.js 24 or newer from nodejs.org first, then run this again. & pause & exit /b 1)
node tools\setup.ts install
pause
