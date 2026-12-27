@echo off
setlocal
cd /d "%~dp0"
if defined NVM_HOME for /d %%N in ("%NVM_HOME%\v22.*") do if exist "%%N\node.exe" set "PATH=%%N;%PATH%"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 (
  echo Please install Node.js 22 or newer and pnpm.
  pause
  exit /b 1
)
if not exist "node_modules\typescript\bin\tsc" call pnpm install --frozen-lockfile
if errorlevel 1 goto failed
call pnpm play
if not errorlevel 1 exit /b 0
:failed
echo Could not run the island demo. Check the error above and ports 3000 and 5173.
pause
exit /b 1
