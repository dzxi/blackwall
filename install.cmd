@echo off
rem Makes "blackwall" work in every terminal of this user.
rem It writes one small file into a folder that is on your PATH already. It changes no setting of Windows and needs no administrator.
rem   install.cmd           set up
rem   install.cmd /remove   take it back
setlocal
set "HERE=%~dp0"

set "TARGET="
call :look "%LOCALAPPDATA%\Microsoft\WindowsApps"
call :look "%APPDATA%\npm"

if /i "%~1"=="/remove" goto remove
if not "%~1"=="" (
  echo Use install.cmd, or install.cmd /remove
  exit /b 1
)

set "NODE="
pushd "%HERE%"
for %%N in (node.exe) do set "NODE=%%~$PATH:N"
popd
if not defined NODE (
  echo Blackwall needs Node.js 24 or newer. Get it from https://nodejs.org, open a new terminal, and run this again.
  exit /b 1
)
"%NODE%" -e "process.exit(+process.versions.node.split('.')[0] >= 24 ? 0 : 1)"
if errorlevel 1 (
  echo Your Node.js is too old. Blackwall needs version 24 or newer: https://nodejs.org
  exit /b 1
)

rem Every time, so that an update also brings the library up to date.
echo Fetching the one library Blackwall uses ...
pushd "%HERE%"
call npm install --omit=dev --no-audit --no-fund
if errorlevel 1 (
  popd
  echo npm could not fetch it. Check your connection and run this again.
  exit /b 1
)
popd

if not defined TARGET (
  echo None of the usual folders is on your PATH, so nothing was changed.
  echo Start Blackwall with its full path: "%HERE%blackwall.cmd"
  echo Or add this folder to your PATH yourself: Settings, System, About, Advanced system settings, Environment Variables.
  exit /b 1
)
if exist "%TARGET%\blackwall.cmd" (
  "%SystemRoot%\System32\find.exe" /i "bin\..\blackwall.cmd" "%TARGET%\blackwall.cmd" >nul || (
    echo "%TARGET%\blackwall.cmd" is there already and was not made by this file. Nothing was changed.
    exit /b 1
  )
)
rem A percent sign in the path has to be written twice.
setlocal enabledelayedexpansion
(echo @"!HERE:%%=%%%%!bin\..\blackwall.cmd" %%*) > "!TARGET!\blackwall.cmd" || (
  echo Could not write to "!TARGET!".
  exit /b 1
)
endlocal
echo Done. In any terminal:
echo   cd your-project
echo   blackwall
echo.
echo The command lies in "%TARGET%\blackwall.cmd". To take it back: .\install.cmd /remove
exit /b 0

:remove
if not defined TARGET goto nothing
if not exist "%TARGET%\blackwall.cmd" goto nothing
"%SystemRoot%\System32\find.exe" /i "bin\..\blackwall.cmd" "%TARGET%\blackwall.cmd" >nul || (
  echo "%TARGET%\blackwall.cmd" was not made by this file, so it stays.
  exit /b 1
)
del "%TARGET%\blackwall.cmd"
echo The command is gone. Your settings and logs are still in "%USERPROFILE%\.blackwall".
exit /b 0

:nothing
echo There is nothing to remove.
exit /b 0

:look
if defined TARGET exit /b 0
if not exist "%~1\" exit /b 0
echo ";%PATH%;" | "%SystemRoot%\System32\find.exe" /i ";%~1;" >nul && set "TARGET=%~1"
exit /b 0
