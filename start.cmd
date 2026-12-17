@echo off
rem Windows version of start.sh: double-click this file. Stop the app with Ctrl+C.
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
if errorlevel 1 pause
