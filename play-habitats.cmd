@echo off
setlocal
cd /d "%~dp0"
set "WORLD_ID=town-habitats"
set "COLS=128"
call "%~dp0play-town.cmd"
exit /b %errorlevel%
