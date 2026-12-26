@echo off
rem SPDX-License-Identifier: MPL-2.0
rem Keep double-click support. Validate the bundled shell before it locks its own files.
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
chcp 65001 >nul 2>nul
pushd "%~dp0" >nul 2>nul || exit /b 1
set "HBS_LAUNCH_SHELL="
for /f "delims=" %%P in ('node.exe scripts\build\prepare-bundled-powershell.cjs --print-ready 2^>nul') do set "HBS_LAUNCH_SHELL=%%P"
if defined HBS_LAUNCH_SHELL goto :launch

rem On a fresh checkout, use an installed shell only to bootstrap the pinned runtime.
for /f "delims=" %%P in ('where.exe "$PATH:pwsh.exe" 2^>nul') do if not defined HBS_LAUNCH_SHELL set "HBS_LAUNCH_SHELL=%%P"
if not defined HBS_LAUNCH_SHELL set "HBS_LAUNCH_SHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

:launch
"%HBS_LAUNCH_SHELL%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dpn0.ps1" %*
set "HBS_EXIT=%ERRORLEVEL%"
popd
endlocal & exit /b %HBS_EXIT%
