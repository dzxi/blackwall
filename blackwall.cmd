@echo off
rem Starts Blackwall from anywhere: cmd.exe, PowerShell, Windows Terminal, a shortcut.
rem No PowerShell script is involved, so no execution policy has to be changed.
setlocal
set "ENTRY=%~dp0bin\blackwall.mjs"
rem The full path, looked up from here: by name alone, or with an empty entry in PATH, a node lying in the current folder
rem would be started, and that folder may be somebody else's.
set "NODE="
pushd "%~dp0"
for %%N in (node.exe) do set "NODE=%%~$PATH:N"
popd
if not defined NODE (
  echo Blackwall needs Node.js 24 or newer. Get it from https://nodejs.org, then open a new terminal.
  exit /b 1
)
rem Leaving the batch file before Node starts spares you "Terminate batch job (Y/N)?" after Ctrl+C.
endlocal & goto #_undefined_# 2>nul || title %ComSpec% & "%NODE%" "%ENTRY%" %*
