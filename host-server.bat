@echo off
rem Host your own Courtyard server. It shows up in everyone's server list.
rem Needs Node.js 20 or newer (https://nodejs.org). Players connect to your
rem computer directly, so forward the port on your router (TCP, default 10000)
rem and allow Node through Windows Firewall when it asks.
rem Once it runs, manage it in your browser: http://localhost:10000/admin
rem (the key is printed below and kept in data\admin-token). For a VPS, see DEDICATED.md.
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Install Node.js 20 or newer from https://nodejs.org first. & pause & exit /b 1)
if not exist node_modules (echo Installing... & call npm install --omit=dev || (pause & exit /b 1))

if "%HOST_NAME%"=="" set /p HOST_NAME=Server name: 
if "%HOST_OWNER%"=="" set /p HOST_OWNER=Your username (you will own the server): 
if "%PORT%"=="" set PORT=10000
if "%PUBLIC_URL%"=="" (
  for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "(Invoke-RestMethod -Uri https://api.ipify.org -TimeoutSec 5)" 2^>nul`) do set PUBLIC_IP=%%i
)
if "%PUBLIC_URL%"=="" if not "%PUBLIC_IP%"=="" set PUBLIC_URL=ws://%PUBLIC_IP%:%PORT%/ws
if "%PUBLIC_URL%"=="" set /p PUBLIC_URL=Your public address (for example ws://203.0.113.5:10000/ws): 
if "%HOST_PASSWORD%"=="" set /p HOST_PASSWORD=Password (leave empty for none): 

rem These are the same public values the game ships with.
if "%MASTER_URL%"=="" set MASTER_URL=https://character-multiplayer.onrender.com
if "%SUPABASE_URL%"=="" set SUPABASE_URL=https://xvrcbtnnmjgdauldnqiq.supabase.co
if "%SUPABASE_KEY%"=="" set SUPABASE_KEY=sb_publishable_FY_psQ1rvUyylul5ukgfBA_CCBpw3-O
if "%DATA_DIR%"=="" set DATA_DIR=%~dp0data

echo.
echo Hosting "%HOST_NAME%" at %PUBLIC_URL%. Close this window to stop.
echo Dashboard: http://localhost:%PORT%/admin
rem Restart from the dashboard (or a crash) starts it again after 3 seconds.
:run
node server.js
echo The server stopped. Starting it again in 3 seconds (close this window to stop)...
timeout /t 3 /nobreak >nul
goto run
