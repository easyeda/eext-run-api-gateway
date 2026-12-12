@echo off
setlocal
set "LOCK=%LOCALAPPDATA%\easyeda-gateway\bridge.lock"
if defined EASYEDA_GATEWAY_HOME set "LOCK=%EASYEDA_GATEWAY_HOME%\bridge.lock"
if not exist "%LOCK%" (
  echo Run API Gateway is not running.
  exit /b 0
)
set /p PID=<"%LOCK%"
taskkill /PID %PID% /T /F >nul 2>nul
if errorlevel 1 (
  echo Could not stop PID %PID%. It may have already exited.
) else (
  echo Run API Gateway stopped.
)
