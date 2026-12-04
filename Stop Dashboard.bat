@echo off
setlocal
if not exist "%~dp0setup.ps1" (
  echo.
  echo Unzip the folder first: right-click the ZIP file, choose Extract All, then open the new folder and double-click Start Dashboard.bat
  echo.
  if not defined START_DASHBOARD_NO_PAUSE pause
  exit /b 1
)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" --stop %*
set "EXIT_CODE=%ERRORLEVEL%"
exit /b %EXIT_CODE%
