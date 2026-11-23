@echo off
setlocal
cd /d "%~dp0"
title Renamer

rem Double-click this file to run Renamer from source.
rem   Start Renamer.cmd            launch (builds first if needed)
rem   Start Renamer.cmd --rebuild  force a rebuild, then launch

if /i "%~1"=="--rebuild" goto rebuild

where node >nul 2>nul
if errorlevel 1 goto nonode

if not exist "node_modules\" (
  echo.
  echo   First run - installing dependencies. This takes a minute...
  echo.
  call npm install
  if errorlevel 1 goto failed
)

if not exist "out\main\index.js" goto rebuild

:launch
echo.
echo   Starting Renamer...
echo.
call npm start
if errorlevel 1 goto failed
exit /b 0

:rebuild
where node >nul 2>nul
if errorlevel 1 goto nonode

if not exist "node_modules\" (
  echo.
  echo   Installing dependencies...
  echo.
  call npm install
  if errorlevel 1 goto failed
)

echo.
echo   Building Renamer...
echo.
call npm run build
if errorlevel 1 goto failed
goto launch

:nonode
echo.
echo   Renamer needs Node.js to run from source, and Node.js is not installed.
echo.
echo   Two ways forward:
echo.
echo     1. Install the LTS build from https://nodejs.org/
echo        then double-click this file again.
echo.
echo     2. If you only want to use the app, download
echo        Renamer-0.1.0-setup.exe from the Releases page.
echo        It needs nothing installed.
echo.
pause
exit /b 1

:failed
echo.
echo   Something went wrong. The lines above say what.
echo   Copy them when asking for help.
echo.
pause
exit /b 1
