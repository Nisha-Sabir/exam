@echo off
cd /d "%~dp0"
echo Starting NextGen AI Institute MS Word Online Examination Portal...
start "" http://localhost:3000
node server.js
pause
