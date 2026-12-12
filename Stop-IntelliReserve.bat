@echo off
rem Stops ONLY the processes started by Start-IntelliReserve.bat.
rem   Stop-IntelliReserve.bat            stop the services, leave MongoDB running
rem   Stop-IntelliReserve.bat --stop-db  also stop the MongoDB container if the launcher started it
rem Docker volumes and data are never deleted.
setlocal
set "IR_ARGS="
if /I "%~1"=="--stop-db" set "IR_ARGS=-StopDatabase"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\IntelliReserve.ps1" stop %IR_ARGS%
set "IR_EXIT=%ERRORLEVEL%"
if not "%IR_EXIT%"=="0" if not defined IR_NO_PAUSE pause
exit /b %IR_EXIT%
