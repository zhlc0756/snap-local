#!/bin/bash
cd "$(dirname "$0")" || exit 1

# Ensure Homebrew / nvm paths are included when double-clicked from macOS Finder
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/current/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[未检测到 Node.js 运行环境]"
  echo "请先前往 https://nodejs.org 下载并安装 Node.js (LTS 版本)，安装后重新双击本文件即可运行。"
  echo ""
  read -r -p "按回车键退出..."
  exit 1
fi

node server.js --open
