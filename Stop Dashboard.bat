@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" --stop %*
set "EXIT_CODE=%ERRORLEVEL%"
exit /b %EXIT_CODE%
