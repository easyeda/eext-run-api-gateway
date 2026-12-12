@echo off
setlocal EnableDelayedExpansion
title Run API Gateway
cd /d "%~dp0"

REM The one and only launcher. It does three things:
REM   1. check Node.js (downloads a portable copy when missing or too old)
REM   2. make sure bridge.mjs is next to this script
REM   3. start the bridge
REM No agent is installed or launched here: point your own CLI / GUI agent at the MCP endpoint
REM shown in the bridge window (or open Run API Gateway settings in EasyEDA and copy the config).

REM ===== injected by build/assets.ts =====
set "NODE_VER=__NODE_VER__"
set "NODE_ARCH=win-x64"
set "NODE_SHA256=__NODE_SHA256__"
set "BRIDGE_VER=__BRIDGE_VER__"
set "BRIDGE_URL=__BRIDGE_URL__"
set "BRIDGE_SHA256=__BRIDGE_SHA256__"
REM ========================================

set "APP_DIR=%LOCALAPPDATA%\easyeda-gateway"
REM Same override bridge.mjs honours, so both read the same config.json
if defined EASYEDA_GATEWAY_HOME set "APP_DIR=%EASYEDA_GATEWAY_HOME%"
set "NODE_HOME=%APP_DIR%\node\%NODE_VER%"
set "NODE_ZIP=node-%NODE_VER%-%NODE_ARCH%.zip"
set "MIRRORS=https://registry.npmmirror.com/-/binary/node https://mirrors.tuna.tsinghua.edu.cn/nodejs-release https://nodejs.org/dist"
set "NODE_MIN=20"

echo [1/3] Checking Node.js ^(need %NODE_MIN%+^) ...
set "NODE_EXE="
if exist "%NODE_HOME%\node.exe" set "NODE_EXE=%NODE_HOME%\node.exe"
if not defined NODE_EXE (
  where node >nul 2>nul
  if not errorlevel 1 (
    for /f "tokens=1 delims=." %%a in ('node -v 2^>nul') do set "NV=%%a"
    set "MAJ=!NV:~1!"
    if !MAJ! GEQ %NODE_MIN% set "NODE_EXE=node"
  )
)
if not defined NODE_EXE (
  echo       Node.js ^>= %NODE_MIN% not found. Downloading portable %NODE_VER% from a mirror ^(about 40MB^)
  if not exist "%APP_DIR%\node" mkdir "%APP_DIR%\node"
  set "GOT="
  for %%m in (%MIRRORS%) do (
    if not defined GOT (
      echo       trying %%m ...
      curl -fL --retry 3 --connect-timeout 15 -o "%TEMP%\%NODE_ZIP%" "%%m/%NODE_VER%/%NODE_ZIP%" && set "GOT=1"
    )
  )
  if not defined GOT ( echo [ERROR] download failed. Check your network and retry. & pause & exit /b 1 )
  set "HASH="
  for /f "skip=1 tokens=*" %%h in ('certutil -hashfile "%TEMP%\%NODE_ZIP%" SHA256 2^>nul') do if not defined HASH set "HASH=%%h"
  if /i not "!HASH!"=="%NODE_SHA256%" ( echo [ERROR] SHA-256 mismatch. File removed. & del "%TEMP%\%NODE_ZIP%" & pause & exit /b 1 )
  tar -xf "%TEMP%\%NODE_ZIP%" -C "%APP_DIR%\node" || powershell -NoProfile -Command "Expand-Archive -Force '%TEMP%\%NODE_ZIP%' '%APP_DIR%\node'"
  move "%APP_DIR%\node\node-%NODE_VER%-%NODE_ARCH%" "%NODE_HOME%" >nul
  del "%TEMP%\%NODE_ZIP%"
  if not exist "%NODE_HOME%\node.exe" ( echo [ERROR] node.exe not found after extraction. & pause & exit /b 1 )
  set "NODE_EXE=%NODE_HOME%\node.exe"
)
set "PATH=%NODE_HOME%;%PATH%"
echo       using %NODE_EXE%

echo [2/3] Checking bridge.mjs ...
if not exist bridge.mjs (
  if not defined BRIDGE_URL (
    echo [ERROR] bridge.mjs not found next to this script.
    echo         In EasyEDA open Run API Gateway and click "Export service package", extract the zip into this folder, then run this script again.
    pause
    exit /b 1
  )
  curl -fL --retry 3 -o bridge.mjs "%BRIDGE_URL%" || ( echo [ERROR] bridge.mjs download failed. & pause & exit /b 1 )
  set "BH="
  for /f "skip=1 tokens=*" %%h in ('certutil -hashfile bridge.mjs SHA256 2^>nul') do if not defined BH set "BH=%%h"
  if /i not "!BH!"=="%BRIDGE_SHA256%" ( echo [ERROR] bridge.mjs checksum mismatch. & del bridge.mjs & pause & exit /b 1 )
)

echo [3/3] Starting bridge ...
"%NODE_EXE%" bridge.mjs %*
pause
