@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -File "%~dp0tools\play-town-ai.ps1"
if not errorlevel 1 exit /b 0
echo AI town failed to start. Check the messages above and ports 3000 and 5173.
pause
exit /b 1
