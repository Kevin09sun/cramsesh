@echo off
rem Starts the LearnHarness production server, reachable from this PC only.
set "REPO=%~dp0..\.."
cd /d "%REPO%"
call npm.cmd start -- -H 127.0.0.1 > "%LOCALAPPDATA%\LearnHarnessAutostart\server.log" 2>&1
