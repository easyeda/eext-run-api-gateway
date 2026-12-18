#!/bin/sh
# Run API Gateway launcher (macOS / Linux; use start-gateway.bat on Windows)
# It only does three things: check Node.js -> ensure bridge.mjs exists -> start the bridge.
# It does not install or launch any agent: point your own CLI / GUI agent at the MCP config.
# Usage: sh start-gateway.sh [--port N] [--host 127.0.0.1]

cd "$(dirname "$0")" || exit 1

NODE_MIN=20

echo "[1/3] Checking Node.js (need ${NODE_MIN}+) ..."
NODE_EXE=""
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)
  case "$NODE_MAJOR" in
    '' | *[!0-9]*) NODE_MAJOR=0 ;;
  esac
  if [ "$NODE_MAJOR" -ge "$NODE_MIN" ]; then
    NODE_EXE="node"
  fi
fi
if [ -z "$NODE_EXE" ]; then
  echo "[ERROR] Node.js ${NODE_MIN} or newer was not found."
  echo "        Install it from https://nodejs.org/ and run this script again."
  exit 1
fi
echo "      using $NODE_EXE ($(node -v))"

echo "[2/3] Checking bridge.mjs ..."
if [ ! -f bridge.mjs ]; then
  echo "[ERROR] bridge.mjs is not next to this script."
  echo "        Open Run API Gateway in EasyEDA, click \"Export service package\", extract the zip into this folder, then run this script again."
  exit 1
fi

echo "[3/3] Starting the bridge ..."
exec "$NODE_EXE" bridge.mjs "$@"
