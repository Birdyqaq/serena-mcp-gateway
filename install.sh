#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "[缺少依赖] 请先安装带 npm 的 Node.js (>= 18): https://nodejs.org/"
  exit 1
fi

node "$SCRIPT_DIR/serena-mcp.mjs" "$@" --setup
npm install -g "$SCRIPT_DIR"
echo '[完成] 可以用 serena-mcp --no-tunnel . 启动当前项目。'
