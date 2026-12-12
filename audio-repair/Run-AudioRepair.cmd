@echo off
rem Double-click to start the audio technician. Arguments are passed through, e.g. Run-AudioRepair.cmd -Mode Auto
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0AudioRepair.ps1" %*
pause
