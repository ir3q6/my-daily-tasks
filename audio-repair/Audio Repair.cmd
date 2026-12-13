@echo off
rem Opens the Audio Repair program window. The minimized console runs the engine;
rem closing it closes the program.
start "Audio Repair" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0AudioRepairGui.ps1" %*
