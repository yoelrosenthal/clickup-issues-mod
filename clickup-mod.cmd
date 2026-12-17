@echo off
rem ClickUp mod for T3 Code. Double-click to install. From a terminal or a scheduler:
rem   clickup-mod.cmd install | update | status | uninstall | schedule [--every <minutes>] | unschedule
rem   options: --wait --start --log <file.log> --asar <path>
rem Exit codes: 0 done, 1 not installed (status), 2 error, 4 T3 Code is open or updating (nothing changed).
rem It runs install.ts with T3 Code's own runtime, so Node need not be installed.
setlocal
set "EXE="
for %%F in ("%LOCALAPPDATA%\Programs\t3code\T3 Code*.exe") do set "EXE=%%~fF"
set "ARGS=%*"
set "HOLD="
if not "%~1"=="" goto run
rem Double-clicked: wait for T3 Code to be quit if it must change, start it after, keep the window.
set "ARGS=install --wait --start"
set "HOLD=1"
:run
if not defined EXE goto node
set "ELECTRON_RUN_AS_NODE=1"
set "ELECTRON_NO_ASAR=1"
"%EXE%" "%~dp0install.ts" %ARGS%
goto done
:node
node "%~dp0install.ts" %ARGS%
:done
set "CODE=%ERRORLEVEL%"
if not defined HOLD exit /b %CODE%
echo.
pause
exit /b %CODE%
