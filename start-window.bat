@echo off
setlocal
cd /d "%~dp0desktop"
if "%ELECTRON_MIRROR%"=="" set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [1/2] First run: installing desktop window, please wait...
  call npm install --registry=https://registry.npmmirror.com --no-audit --no-fund || goto :fail
)
echo [2/2] Starting Noetix-Orin floating window...
echo Drag the top strip to move, drag edges to resize, Alt+S screenshot, Alt+H hide/show.
call npm start || goto :fail
goto :eof
:fail
echo.
echo Start failed. Please check the message above (Node.js 18+ required).
pause
