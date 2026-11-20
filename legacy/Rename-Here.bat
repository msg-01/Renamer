@echo off
setlocal EnableDelayedExpansion
title Chapter Folder Renamer - HERE mode
cd /d "%~dp0"

echo ============================================================
echo    CHAPTER FOLDER RENAMER
echo    "HERE" MODE  -  works on the folder it sits in
echo ============================================================
echo.
echo   This tool lives in:
echo.
echo       %~dp0
echo.
echo   Copy this folder anywhere - a drive root like F:\ , a USB stick,
echo   or any subfolder - and it will scan THAT location.
echo.
echo   It looks for folders like "Chapter 1_bb5ec6" and renames them
echo   to "Chapter 1". Files inside are never touched.
echo.
echo ============================================================
echo   STEP 1 of 2 - PREVIEW (nothing is changed)
echo ============================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Rename-ChapterFolders.ps1" -Path "%~dp0."

echo.
echo ============================================================
echo   STEP 2 of 2 - APPLY
echo ============================================================
echo.
echo   Every rename is logged. An undo script is written
echo   automatically, so this is fully reversible.
echo.
set /p "confirm=  Type YES to rename now (anything else quits): "

if /i not "%confirm%"=="YES" goto end

echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Rename-ChapterFolders.ps1" -Path "%~dp0." -Apply

echo.
echo ============================================================
echo   DONE.
echo.
echo   To undo, run the newest undo-*.ps1 inside _rename_logs ,
echo   or launch Rename-Folders.bat and choose option 3.
echo ============================================================

:end
echo.
pause
endlocal
exit /b 0
