#!/bin/sh
# Run API Gateway 停止脚本（macOS / Linux；Windows 用 stop.bat）
DIR="${EASYEDA_GATEWAY_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/easyeda-gateway}"
LOCK="$DIR/bridge.lock"
if [ ! -f "$LOCK" ]; then
  echo "Run API Gateway 未在运行。"
  exit 0
fi
PID=$(cat "$LOCK" 2>/dev/null)
if [ -n "$PID" ] && kill "$PID" 2>/dev/null; then
  echo "Run API Gateway 已停止。"
else
  echo "无法停止进程 $PID，它可能已经退出。"
fi
