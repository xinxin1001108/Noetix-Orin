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

rem ---- 3) Defaults from proxy.conf, passed to Python via env vars ----
rem     Command-line --url / --room always override these (argparse default = env var).
set "CONF=%~dp0proxy.conf"
rem Running from a sibling copy (e.g. the publish folder)? reuse the project's config/models.
if not exist "%CONF%" if exist "%~dp0..\ThesisDefenseAssistant\proxy.conf" set "CONF=%~dp0..\ThesisDefenseAssistant\proxy.conf"
set "DEFENSE_SERVER_URL="
set "DEFENSE_ROOM="
if exist "%CONF%" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%CONF%") do (
    if /i "%%a"=="url" set "DEFENSE_SERVER_URL=%%b"
    if /i "%%a"=="room" set "DEFENSE_ROOM=%%b"
  )
)
if not defined DEFENSE_SERVER_URL set "DEFENSE_SERVER_URL=http://127.0.0.1:3000"

rem ---- 4) Pass named args (--url "..." --room xxx ...) straight to Python ----
rem     proxy.conf values are argparse defaults, so explicit args win automatically.
set "PYARGS=%*"

rem No local models\ ? reuse the sibling project's offline models instead of downloading.
if not exist "%~dp0models" (
  if exist "%~dp0..\ThesisDefenseAssistant\models\faster-whisper-base" (
    set PYARGS=%PYARGS% --model "%~dp0..\ThesisDefenseAssistant\models\faster-whisper-base" --precise-model "%~dp0..\ThesisDefenseAssistant\models\faster-whisper-small"
  )
)

echo [3/3] URL : %DEFENSE_SERVER_URL%
if defined DEFENSE_ROOM echo       ROOM: %DEFENSE_ROOM%
if defined PYARGS echo       ARGS: %PYARGS%
if not exist "%~dp0models" if not exist "%~dp0..\ThesisDefenseAssistant\models\faster-whisper-base" echo       NOTE: no models\ here; Whisper will download on first run.
echo.

if /i "%NOETIX_DRYRUN%"=="1" (
  echo DRYRUN command: %PY% -u "%~dp0tools\loopback_whisper.py" %PYARGS%
  exit /b 0
)

echo Starting loopback capture. KEEP THIS WINDOW OPEN. Press Ctrl+C to stop.
echo.
%PY% -u "%~dp0tools\loopback_whisper.py" %PYARGS%
echo.
echo Agent stopped.
pause
