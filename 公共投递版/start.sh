#!/usr/bin/env bash
# 云枢 · 一键启动（Node ≥ 18）
# 用法：bash start.sh   （前台运行）  |  nohup bash start.sh &  （后台）
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js，请先安装 Node ≥ 18：https://nodejs.org"
  exit 1
fi
MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$MAJOR" -lt 18 ]; then
  echo "Node 版本过低（$(node -v)），需要 ≥ 18"
  exit 1
fi

exec node server.js
