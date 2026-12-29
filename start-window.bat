@echo off
setlocal EnableExtensions EnableDelayedExpansion
rem shift moves %0 too, so freeze the script directory before parsing args
set "BASE=%~dp0"
cd /d "%BASE%desktop"

rem ---- Named args: --url "https://...?sharecode=..." --room abc123 ----
:parse
if "%~1"=="" goto :parsed
if /i "%~1"=="--room" (
  set "DEFENSE_WINDOW_ROOM=%~2"
  shift
  shift
  goto :parse
)
if /i "%~1"=="--url" (
  set "DEFENSE_WINDOW_URL=%~2"
  shift
  shift
  goto :urltail
)
shift
goto :parse

rem cmd treats '=' as a separator when PowerShell omits quotes: re-attach the tail.
rem Kept outside the block so %~1 is expanded AFTER each shift.
:urltail
if "%~1"=="" goto :parsed
if /i "%~1"=="--room" goto :parse
if /i "%~1"=="--url" goto :parse
set "DEFENSE_WINDOW_URL=!DEFENSE_WINDOW_URL!=%~1"
shift
goto :urltail

:parsed

set "ELECTRON_EXE=%BASE%desktop\node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON_EXE%" goto :install

echo [2/2] Starting Noetix-Orin floating window...
echo Drag the top strip to move, drag edges to resize, Alt+S screenshot, Alt+H hide/show.
if defined DEFENSE_WINDOW_ROOM echo       ROOM: %DEFENSE_WINDOW_ROOM%
if /i "%NOETIX_DRYRUN%"=="1" (
  echo DRYRUN exe: %ELECTRON_EXE%
  if defined DEFENSE_WINDOW_URL echo DRYRUN url: %DEFENSE_WINDOW_URL%
  if defined DEFENSE_WINDOW_ROOM echo DRYRUN room: %DEFENSE_WINDOW_ROOM%
  exit /b 0
)
"%ELECTRON_EXE%" . || goto :fail
goto :eof

:install
echo [1/2] First run: installing desktop window, please wait...
if "%ELECTRON_MIRROR%"=="" set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
rem Node may live outside PATH: probe usual locations before giving up.
set "NPMCMD="
for /f "delims=" %%v in ('where npm.cmd 2^>nul') do if not defined NPMCMD set "NPMCMD=%%v"
if not defined NPMCMD if exist "%USERPROFILE%\.workbuddy\binaries\node\versions" (
  for /f "delims=" %%v in ('dir /b /s "%USERPROFILE%\.workbuddy\binaries\node\versions\npm.cmd" 2^>nul') do if not defined NPMCMD set "NPMCMD=%%v"
)
if not defined NPMCMD if exist "%ProgramFiles%\nodejs\npm.cmd" set "NPMCMD=%ProgramFiles%\nodejs\npm.cmd"
if not defined NPMCMD if exist "%LOCALAPPDATA%\Programs\nodejs\npm.cmd" set "NPMCMD=%LOCALAPPDATA%\Programs\nodejs\npm.cmd"
if not defined NPMCMD (
  echo.
  echo [ERROR] Node.js / npm not found. Install Node.js 18+ from https://nodejs.org/
  echo         Then run this script again.
  pause
  exit /b 1
)
call "%NPMCMD%" install --registry=https://registry.npmmirror.com --no-audit --no-fund || goto :fail
if not exist "%ELECTRON_EXE%" goto :fail
echo [2/2] Starting Noetix-Orin floating window...
"%ELECTRON_EXE%" . || goto :fail
goto :eof

:fail
echo.
echo Start failed. Please check the message above (Node.js 18+ required).
pause
