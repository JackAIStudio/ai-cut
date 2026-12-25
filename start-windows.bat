@echo off
chcp 65001 >nul
pushd "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 20 或更高版本。
  pause
  popd
  exit /b 1
)
node server.mjs %*
if errorlevel 1 pause
popd
