@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo.
echo   BizFlow 运营验证台  正在启动...
echo.

set "NODE="
where node >nul 2>nul && set "NODE=node"

if not defined NODE (
  for /d %%D in ("%LOCALAPPDATA%\Doubao\User Data\sandbox_runtime\bases\*") do (
    if exist "%%D\node\node.exe" set "NODE=%%D\node\node.exe"
  )
)

if not defined NODE (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
)
if not defined NODE (
  if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
)

if not defined NODE (
  echo   [×] 没有找到 node.exe。
  echo       1) 装一个 Node 18+（https://nodejs.org），或
  echo       2) 用这条命令指定：set NODE=你的node.exe路径 ^&^& start.cmd
  echo.
  pause
  exit /b 1
)

echo   Node: %NODE%
for /f "delims=" %%V in ('"%NODE%" -v') do echo   版本: %%V
echo.

REM 依赖探测：本 MVP 用 Node 内置的 node:sqlite（Node >= 22.5，本机 v22.23.2 免 flag 可用）
"%NODE%" -e "require('node:sqlite')" >nul 2>nul
if errorlevel 1 (
  echo   [x] 这个 Node 没有内置 node:sqlite，无法开库。
  echo       需要 Node 22.5 及以上（本机实测 v22.23.2 免 flag 可用）。
  echo       装好新版本后重新双击本脚本即可，无需 npm install。
  echo.
  pause
  exit /b 1
)
echo   依赖检查：node:sqlite 可用（SQLite 走内置模块，无需 npm install）
echo.

REM 后台等 2 秒，读服务写下的实际端口（8787 被占会自动 +1），再打开浏览器
REM 路径用 %~dp0 拼绝对路径：即使从别的目录双击、或 cmd 的工作目录被改掉，也能读到本目录的 data\.port
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; $p='%~dp0data\.port'; if (Test-Path $p) { $port=(Get-Content $p -Raw).Trim() } else { $port='8787' }; Start-Process ('http://127.0.0.1:' + $port)"

REM 显式用绝对路径起服务，不依赖当前工作目录
"%NODE%" "%~dp0server.js"
echo.
echo   服务已停止。按任意键关闭窗口。
pause >nul