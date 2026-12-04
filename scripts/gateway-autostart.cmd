@echo off
rem P5.4.4 Gateway launcher for the per-user Windows logon task.
rem Runs the supervisor (one gateway, bounded restarts). No LINE, Ollama,
rem model runtime or background worker is started here.
setlocal
cd /d "%~dp0.."
if not exist "data" mkdir "data"
node scripts\gateway-supervisor.js >> "data\gateway-autostart.log" 2>&1
endlocal
