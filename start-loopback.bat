@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo ==========================================
echo   Noetix-Orin  Loopback Whisper Agent
echo ==========================================
echo.

rem ---- 1) Find a real Python (ignore the Microsoft Store alias) ----
set "PY="
for /f "delims=" %%v in ('python -V 2^>nul') do set "PY=python"
if not defined PY for /f "delims=" %%v in ('py -3 -V 2^>nul') do set "PY=py -3"
if not defined PY (
  for %%p in (
    "%USERPROFILE%\.workbuddy\binaries\python\versions\3.13.12\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
    "C:\Python313\python.exe"
    "C:\Python312\python.exe"
    "C:\Python311\python.exe"
  ) do if not defined PY if exist %%p set "PY=%%~p"
)
if not defined PY (
  echo [ERROR] Python was not found on this computer.
  echo         Install Python 3.10+ from https://www.python.org/downloads/
  echo         and tick "Add python.exe to PATH" during setup.
  echo.
  pause
  exit /b 1
)
echo [1/3] Python: %PY%
%PY% -V

rem ---- 2) Dependencies ----
%PY% -c "import soundcard,faster_whisper,numpy" >nul 2>nul
if errorlevel 1 (
  echo [2/3] Installing soundcard + faster-whisper ...
  %PY% -m pip install -i https://mirrors.cloud.tencent.com/pypi/simple "soundcard>=0.4.6" faster-whisper
) else (
  echo [2/3] Dependencies OK
)

rem ---- 3) Target URL and room (proxy.conf, then command-line override) ----
set "CONF=%~dp0proxy.conf"
set "TARGET_URL="
set "TARGET_ROOM="
if exist "%CONF%" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%CONF%") do (
    if /i "%%a"=="url" set "TARGET_URL=%%b"
    if /i "%%a"=="room" set "TARGET_ROOM=%%b"
  )
)
if not "%~1"=="" set "TARGET_URL=%~1"
if not "%~2"=="" set "TARGET_ROOM=%~2"
if not defined TARGET_URL set "TARGET_URL=http://127.0.0.1:3000"

set ARGS=--url "%TARGET_URL%"
if defined TARGET_ROOM set ARGS=%ARGS% --room %TARGET_ROOM%

echo [3/3] URL : %TARGET_URL%
if defined TARGET_ROOM echo       ROOM: %TARGET_ROOM%
echo.

if /i "%NOETIX_DRYRUN%"=="1" (
  echo DRYRUN command: %PY% -u "%~dp0tools\loopback_whisper.py" %ARGS%
  exit /b 0
)

echo Starting loopback capture. KEEP THIS WINDOW OPEN. Press Ctrl+C to stop.
echo.
%PY% -u "%~dp0tools\loopback_whisper.py" %ARGS% %3 %4 %5 %6
echo.
echo Agent stopped.
pause
