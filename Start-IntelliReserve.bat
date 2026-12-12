@echo off
rem Starts IntelliReserve locally (MongoDB in Docker, API, forecasting, assistant, web app).
rem   Start-IntelliReserve.bat            normal start
rem   Start-IntelliReserve.bat --setup    first-time setup / repair (installs dependencies, never deletes data)
rem   Start-IntelliReserve.bat --no-browser
setlocal
set "IR_ARGS="
:parse
if "%~1"=="" goto run
if /I "%~1"=="--setup" set "IR_ARGS=%IR_ARGS% -Setup"
if /I "%~1"=="--repair" set "IR_ARGS=%IR_ARGS% -Setup"
if /I "%~1"=="--no-browser" set "IR_ARGS=%IR_ARGS% -NoBrowser"
if /I "%~1"=="--status" goto status
shift
goto parse
:run
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\IntelliReserve.ps1" start %IR_ARGS%
set "IR_EXIT=%ERRORLEVEL%"
goto done
:status
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\IntelliReserve.ps1" status
set "IR_EXIT=%ERRORLEVEL%"
:done
if not "%IR_EXIT%"=="0" if not defined IR_NO_PAUSE pause
exit /b %IR_EXIT%
