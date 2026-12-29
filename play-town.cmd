@echo off
setlocal
cd /d "%~dp0"
where cargo >nul 2>&1
if not errorlevel 1 (
  cargo run --release --locked -- play-town
) else if exist "target\release\world-runtime.exe" (
  "target\release\world-runtime.exe" play-town
) else (
  echo Please install Rust and Cargo, then try again.
  pause
  exit /b 1
)
if not errorlevel 1 exit /b 0
echo Could not run the town demo. Check the error above and ports 3000 and 5173.
pause
exit /b 1
