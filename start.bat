@echo off
chcp 65001 >nul
title SnapLocal - 局域网手机拍照本地保存工具
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo [未检测到 Node.js 运行环境]
  echo 请先前往 https://nodejs.org 下载并安装 Node.js ^(LTS 版本^)，安装后重新双击本文件即可启动。
  echo.
  pause
  exit /b 1
)

node server.js --open
echo.
pause
