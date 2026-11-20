@echo off
setlocal EnableDelayedExpansion
title Chapter Folder Renamer
cd /d "%~dp0"

set "DEFAULT_PATH=%~dp0"

:menu
cls
echo ============================================================
echo    CHAPTER FOLDER RENAMER
echo    Chapter 1_bb5ec6  --^>  Chapter 1
echo ============================================================
echo.
echo   Target: %DEFAULT_PATH%
echo.
echo   [1] Preview  (dry run - shows what would change, changes nothing)
echo   [2] Apply    (renames the folders, writes an undo script)
echo   [3] Undo     (revert the most recent run)
echo   [4] Change target folder
echo   [5] Exit
echo.
set /p "choice=  Choose 1-5: "

if "%choice%"=="1" goto preview
if "%choice%"=="2" goto apply
if "%choice%"=="3" goto undo
if "%choice%"=="4" goto changepath
if "%choice%"=="5" goto end
goto menu

:changepath
echo.
set /p "DEFAULT_PATH=  Enter folder path (e.g. F:\Manga18fx (EN)): "
goto menu

:preview
cls
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Rename-ChapterFolders.ps1" -Path "%DEFAULT_PATH%"
echo.
pause
goto menu

:apply
cls
echo WARNING: this will rename matching folders under:
echo    %DEFAULT_PATH%
echo.
echo An undo script is written automatically, so this is reversible.
echo.
set /p "confirm=  Type YES to proceed: "
if /i not "%confirm%"=="YES" goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Rename-ChapterFolders.ps1" -Path "%DEFAULT_PATH%" -Apply
echo.
pause
goto menu

:undo
cls
echo Most recent undo scripts:
echo.
if not exist "_rename_logs\undo-*.ps1" (
    echo   No undo scripts found.
    echo.
    pause
    goto menu
)
for /f "delims=" %%f in ('dir /b /o-d "_rename_logs\undo-*.ps1" 2^>nul') do (
    echo   %%f
    set "LATEST=%%f"
    goto undofound
)
:undofound
echo.
echo   Latest: !LATEST!
echo.
set /p "confirm=  Revert that run? Type YES to proceed: "
if /i not "%confirm%"=="YES" goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "_rename_logs\!LATEST!" -Apply
echo.
pause
goto menu

:end
endlocal
exit /b 0
