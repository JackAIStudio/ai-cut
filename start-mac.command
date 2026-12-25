#!/bin/bash
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null 2>&1; then
  echo "请先安装 Node.js 20 或更高版本。"
  read -r -p "按回车键退出…"
  exit 1
fi
node server.mjs "$@" || { read -r -p "按回车键退出…"; exit 1; }
