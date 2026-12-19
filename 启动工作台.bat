@echo off
rem SPDX-License-Identifier: MPL-2.0
rem HBS (HongBaoShu) Windows development launcher.
rem Run with --help to view available options.

setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul 2>nul

set "ERRORLEVEL="
set "HBS_SCRIPT_NAME=%~nx0"

pushd "%~dp0" >nul 2>nul
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" (
    echo [ERROR] Failed to switch to repository root: "%~dp0"
    exit /b 1
)

rem Keep the launcher environment clean for Node.js, Python helpers, and Electron.
set "PYTHONUTF8=1"
set "NODE_DISABLE_COLORS=0"
set "ELECTRON_RUN_AS_NODE="

rem Defaults (overridable via CLI flags or environment variables).
set "HBS_MODE=dev"
set "HBS_NPM_SCRIPT=dev"
set "HBS_CHECK_ONLY=0"
set "HBS_FORCE_CI=0"
if not defined HBS_USE_MIRROR set "HBS_USE_MIRROR=0"
if not defined HBS_NO_PAUSE set "HBS_NO_PAUSE=0"
if defined CI set "HBS_NO_PAUSE=1"

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--help" goto :show_help
if /i "%~1"=="-h" goto :show_help
if "%~1"=="/?" goto :show_help
if /i "%~1"=="--check" (
    set "HBS_CHECK_ONLY=1"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--ci" (
    set "HBS_FORCE_CI=1"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--install" (
    set "HBS_FORCE_CI=1"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--mirror" (
    set "HBS_USE_MIRROR=1"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--minimal" (
    set "HBS_MODE=minimal"
    set "HBS_NPM_SCRIPT=dev:frontend:minimal"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--electron-dev" (
    set "HBS_MODE=electron-dev"
    set "HBS_NPM_SCRIPT=electron:dev"
    shift /1
    goto :parse_args
)
if /i "%~1"=="--no-pause" (
    set "HBS_NO_PAUSE=1"
    shift /1
    goto :parse_args
)
echo [ERROR] Unknown option: %~1
echo         Run "%HBS_SCRIPT_NAME% --help" for usage.
set "EXIT_CODE=2"
goto :exit_now

:args_done
if "%HBS_CHECK_ONLY%"=="1" (
    set "HBS_NO_PAUSE=1"
    title HBS - Workbench Preflight Check
) else (
    title HBS - AI Workbench ^(%HBS_MODE%^)
)

rem --- Step 0: Verify repository root and core toolchain presence ---
if not exist "package.json" (
    echo [ERROR] package.json was not found in "%CD%".
    echo         Keep this launcher in the HBS repository root ^(create a shortcut rather than copying the file^).
    set "EXIT_CODE=1"
    goto :fail
)

where node >nul 2>nul
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" (
    echo [ERROR] Node.js was not found in PATH.
    echo         Required: Node.js ^>=22.22.2 ^(22.x^), ^>=24.15.0 ^(24.x^), or ^>=26.15.1; npm ^>=10.
    echo         Install a supported release from https://nodejs.org/ and see CONTRIBUTING.md.
    set "EXIT_CODE=1"
    goto :fail
)

where npm >nul 2>nul
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" (
    echo [ERROR] npm was not found in PATH.
    echo         Required: npm ^>=10 ^(bundled with supported Node.js releases^).
    set "EXIT_CODE=1"
    goto :fail
)

rem --- Collect project, runtime, and Git metadata ---
set "APP_VER=unknown"
set "NODE_VER="
set "NODE_ARCH="
set "NPM_VER="
set "NPM_PKG="
if exist "%APPDATA%\npm\node_modules\npm\package.json" (
    set "NPM_PKG=%APPDATA%\npm\node_modules\npm\package.json"
)

for /f "usebackq tokens=1,* delims==" %%A in (`node -e "const path=require('node:path'),p=require('./package.json'),f=process.env.NPM_PKG?process.env.NPM_PKG:path.join(path.dirname(process.execPath),'node_modules/npm/package.json');let nv='';try{nv=require(f).version}catch{};console.log('APP_VER='+(p.version?p.version:'unknown'));console.log('NODE_VER='+process.version);console.log('NODE_ARCH='+process.arch);console.log('NPM_VER='+nv)" 2^>nul`) do (
    set "%%A=%%B"
)

if not defined NPM_VER (
    for /f "delims=" %%N in ('call npm -v 2^>nul') do set "NPM_VER=%%N"
)

set "GIT_BRANCH="
set "GIT_COMMIT="
if not exist ".git" goto :git_metadata_done
where git >nul 2>nul
set "STEP_EXIT=%ERRORLEVEL%"
if "%STEP_EXIT%"=="0" (
    for /f "delims=" %%B in ('git branch --show-current 2^>nul') do set "GIT_BRANCH=%%B"
    for /f "delims=" %%H in ('git rev-parse --short^=7 HEAD 2^>nul') do set "GIT_COMMIT=%%H"
)
:git_metadata_done

set "VERSION_DISPLAY=v%APP_VER%"
if defined GIT_COMMIT (
    if defined GIT_BRANCH (
        set "VERSION_DISPLAY=v%APP_VER% (%GIT_BRANCH% @ %GIT_COMMIT%)"
    ) else (
        set "VERSION_DISPLAY=v%APP_VER% (detached @ %GIT_COMMIT%)"
    )
)

if "%HBS_CHECK_ONLY%"=="1" (
    set "MODE_DISPLAY=check (preflight only)"
) else (
    set "MODE_DISPLAY=%HBS_MODE% (npm run %HBS_NPM_SCRIPT%)"
)

set "NODE_VER_LABEL=%NODE_VER%"
if not defined NODE_VER_LABEL set "NODE_VER_LABEL=unknown"
set "NPM_VER_LABEL=%NPM_VER%"
if not defined NPM_VER_LABEL set "NPM_VER_LABEL=unknown"

set "RUNTIME_DISPLAY=Node.js %NODE_VER_LABEL%"
if defined NODE_ARCH set "RUNTIME_DISPLAY=%RUNTIME_DISPLAY% (win32-%NODE_ARCH%)"
set "RUNTIME_DISPLAY=%RUNTIME_DISPLAY% | npm %NPM_VER_LABEL%"

rem Print header with delayed expansion so special characters in paths or branches stay literal.
setlocal EnableDelayedExpansion
echo HBS ^(HongBaoShu^) - Development Workbench
echo ============================================================
echo   Version   !VERSION_DISPLAY!
echo   Runtime   !RUNTIME_DISPLAY!
echo   Mode      !MODE_DISPLAY!
if "!HBS_USE_MIRROR!"=="1" echo   Mirror    npmmirror ^(install/repair only^)
echo   Workdir   !CD!
echo ============================================================
echo.
endlocal

rem --- Step 1: Validate runtime versions against package.json engines ---
set "CHECK_FAILED=0"
echo [1/3] Runtime environment

call :check_node_version
if "%NODE_OK%"=="1" (
    echo       Node.js   OK    %NODE_VER_LABEL%
) else (
    echo       Node.js   FAIL  %NODE_VER_LABEL%
    echo                 Required: Node.js ^>=22.22.2 ^(22.x^), ^>=24.15.0 ^(24.x^), or ^>=26.15.1
    echo                 Install a supported release from https://nodejs.org/ and see CONTRIBUTING.md.
    set "CHECK_FAILED=1"
)

call :check_npm_version
if "%NPM_OK%"=="1" (
    echo       npm       OK    %NPM_VER_LABEL%
) else (
    echo       npm       FAIL  %NPM_VER_LABEL%
    echo                 Required: npm ^>=10 ^(see package.json engines.npm^).
    set "CHECK_FAILED=1"
)

if "%CHECK_FAILED%"=="1" if not "%HBS_CHECK_ONLY%"=="1" (
    set "EXIT_CODE=1"
    goto :fail
)

rem --- Step 2: Verify dependencies and Electron runtime ---
echo.
echo [2/3] Dependencies and Electron runtime

set "DEPS_STATE=ok"
set "DEPS_REASON="
if "%HBS_FORCE_CI%"=="1" (
    set "DEPS_STATE=forced"
    set "DEPS_REASON=clean sync requested"
) else if not exist "node_modules\" (
    set "DEPS_STATE=missing"
    set "DEPS_REASON=node_modules is missing"
) else if not exist "node_modules\.package-lock.json" (
    set "DEPS_STATE=incomplete"
    set "DEPS_REASON=node_modules is incomplete"
) else if not exist "node_modules\electron\package.json" (
    set "DEPS_STATE=incomplete"
    set "DEPS_REASON=Electron package metadata is missing"
)
if not "%DEPS_STATE%"=="ok" goto :deps_checked
if not exist "package-lock.json" goto :deps_checked
node -e "const fs=require('node:fs'); if (fs.statSync('package-lock.json').mtimeMs > fs.statSync('node_modules/.package-lock.json').mtimeMs) process.exit(3)" >nul 2>nul
set "STEP_EXIT=%ERRORLEVEL%"
if "%STEP_EXIT%"=="3" (
    set "DEPS_STATE=outdated"
    set "DEPS_REASON=package-lock.json is newer than node_modules"
) else if not "%STEP_EXIT%"=="0" (
    echo [ERROR] Could not compare dependency timestamps. Exit code %STEP_EXIT%.
    set "EXIT_CODE=%STEP_EXIT%"
    goto :fail
)
:deps_checked

if "%DEPS_STATE%"=="ok" (
    if exist "package-lock.json" (
        echo       Packages  OK    node_modules synced with package-lock.json
    ) else (
        echo       Packages  OK    node_modules present
    )
) else if "%HBS_CHECK_ONLY%"=="1" (
    echo       Packages  FAIL  %DEPS_REASON% ^(run "%HBS_SCRIPT_NAME% --ci" or "npm ci"^)
    set "CHECK_FAILED=1"
) else (
    goto :dependencies_needed
)
goto :dependencies_ready
:dependencies_needed
set "INSTALL_CMD=npm ci"
if not exist "package-lock.json" set "INSTALL_CMD=npm install"
call :sync_dependencies
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :fail
:dependencies_ready

call :probe_electron
if defined ELECTRON_VER (
    echo       Electron  OK    v%ELECTRON_VER%
) else if "%HBS_CHECK_ONLY%"=="1" (
    if not exist "node_modules\electron\package.json" (
        echo       Electron  SKIP  waiting for dependencies
    ) else (
        echo       Electron  FAIL  runtime binary missing or incomplete ^(run "npm rebuild electron"^)
    )
    set "CHECK_FAILED=1"
) else (
    goto :electron_repair_needed
)
goto :electron_ready
:electron_repair_needed
call :repair_electron
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :fail
:electron_ready

if "%HBS_CHECK_ONLY%"=="1" (
    echo.
    if "%CHECK_FAILED%"=="1" (
        echo [FAIL] Preflight checks failed. Resolve the items above before launching.
        set "EXIT_CODE=1"
    ) else (
        echo [OK] All preflight checks passed.
        set "EXIT_CODE=0"
    )
    goto :exit_now
)

rem --- Step 3: Launch workbench ---
echo.
echo [3/3] Launching workbench ^(npm run %HBS_NPM_SCRIPT%^)
if /i "%HBS_NPM_SCRIPT%"=="dev" (
    echo       predev verifies Electron SQLite, dev icon, native runtime, and bundled plugins.
)
echo.

call npm run %HBS_NPM_SCRIPT%
set "EXIT_CODE=%ERRORLEVEL%"

if "%EXIT_CODE%"=="0" goto :exit_now
if "%EXIT_CODE%"=="-1073741510" goto :user_stopped
if "%EXIT_CODE%"=="3221225786" goto :user_stopped

echo.
echo ------------------------------------------------------------
echo [ERROR] Workbench exited with code %EXIT_CODE%.
echo         Troubleshooting:
echo         - Native runtime build failed: verify Rust ^(cargo^) and VS Build Tools
echo         - Electron SQLite mismatch: run "npm run rebuild:native"
echo         - Environment diagnostics: run "%HBS_SCRIPT_NAME% --check"
echo         - Full setup guide: see CONTRIBUTING.md
echo ------------------------------------------------------------
goto :fail

:user_stopped
echo.
echo [INFO] Workbench stopped by user.
set "EXIT_CODE=0"
goto :exit_now

:check_node_version
rem Matches package.json engines.node: ^22.22.2 || ^24.15.0 || >=26.15.1
set "NODE_OK=0"
set "NODE_MAJOR="
set "NODE_MINOR="
set "NODE_PATCH="
if not defined NODE_VER exit /b 0
for /f "tokens=1-3 delims=v.-" %%A in ("%NODE_VER%") do (
    set "NODE_MAJOR=%%A"
    set "NODE_MINOR=%%B"
    set "NODE_PATCH=%%C"
)
if not defined NODE_MAJOR exit /b 0
if not defined NODE_MINOR exit /b 0
if not defined NODE_PATCH set "NODE_PATCH=0"
echo(%NODE_MAJOR%|findstr /r "^[0-9][0-9]*$" >nul 2>nul || exit /b 0
echo(%NODE_MINOR%|findstr /r "^[0-9][0-9]*$" >nul 2>nul || exit /b 0
echo(%NODE_PATCH%|findstr /r "^[0-9][0-9]*$" >nul 2>nul || exit /b 0
if %NODE_MAJOR% EQU 22 (
    if %NODE_MINOR% GTR 22 set "NODE_OK=1"
    if %NODE_MINOR% EQU 22 if %NODE_PATCH% GEQ 2 set "NODE_OK=1"
)
if %NODE_MAJOR% EQU 24 (
    if %NODE_MINOR% GTR 15 set "NODE_OK=1"
    if %NODE_MINOR% EQU 15 if %NODE_PATCH% GEQ 0 set "NODE_OK=1"
)
if %NODE_MAJOR% EQU 26 (
    if %NODE_MINOR% GTR 15 set "NODE_OK=1"
    if %NODE_MINOR% EQU 15 if %NODE_PATCH% GEQ 1 set "NODE_OK=1"
)
if %NODE_MAJOR% GTR 26 set "NODE_OK=1"
exit /b 0

:check_npm_version
rem Matches package.json engines.npm: >=10
set "NPM_OK=0"
set "NPM_MAJOR="
if not defined NPM_VER exit /b 0
for /f "tokens=1 delims=.-" %%M in ("%NPM_VER%") do set "NPM_MAJOR=%%M"
if not defined NPM_MAJOR exit /b 0
echo(%NPM_MAJOR%|findstr /r "^[0-9][0-9]*$" >nul 2>nul || exit /b 0
if %NPM_MAJOR% GEQ 10 set "NPM_OK=1"
exit /b 0

:sync_dependencies
node "scripts\checks\check-node-modules-locks.cjs"
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" exit /b %STEP_EXIT%
echo       Packages  SYNC  %DEPS_REASON%; running %INSTALL_CMD%...
call :run_with_network_env %INSTALL_CMD%
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" (
    echo.
    echo [ERROR] %INSTALL_CMD% failed with exit code %STEP_EXIT%.
    echo         Troubleshooting:
    echo         - Network or download timeout: retry with "%HBS_SCRIPT_NAME% --mirror"
    echo         - Locked files ^(EPERM/EBUSY^): close running HBS windows or editors holding node_modules
    echo         - Toolchain requirements: see CONTRIBUTING.md
    exit /b %STEP_EXIT%
)
echo       Packages  OK    dependencies synced
exit /b 0

:repair_electron
echo       Electron  SYNC  runtime binary missing or incomplete; running npm rebuild electron...
call :run_with_network_env npm rebuild electron
set "STEP_EXIT=%ERRORLEVEL%"
if not "%STEP_EXIT%"=="0" (
    echo.
    echo [ERROR] Electron runtime repair failed.
    echo         If downloads timed out, retry with "%HBS_SCRIPT_NAME% --mirror" or set ELECTRON_MIRROR.
    exit /b %STEP_EXIT%
)
call :probe_electron
if not defined ELECTRON_VER (
    echo.
    echo [ERROR] Electron runtime is still unavailable after repair.
    echo         Try running "%HBS_SCRIPT_NAME% --ci" or check antivirus/file-lock exclusions for node_modules\electron.
    exit /b 1
)
echo       Electron  OK    v%ELECTRON_VER% ^(repaired^)
exit /b 0

:probe_electron
set "ELECTRON_VER="
if not exist "node_modules\electron\package.json" exit /b 0
for /f "usebackq delims=" %%E in (`node -e "const fs=require('node:fs');if(fs.existsSync(require('./node_modules/electron')))console.log(require('./node_modules/electron/package.json').version)" 2^>nul`) do (
    set "ELECTRON_VER=%%E"
)
exit /b 0

:run_with_network_env
setlocal EnableExtensions DisableDelayedExpansion
if not "%HBS_USE_MIRROR%"=="1" goto :run_with_network_env_exec
if not defined NPM_CONFIG_REGISTRY set "NPM_CONFIG_REGISTRY=https://registry.npmmirror.com/"
if not defined ELECTRON_MIRROR set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
if not defined ELECTRON_BUILDER_BINARIES_MIRROR set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
if not defined npm_config_fetch_retries set "npm_config_fetch_retries=5"
if not defined npm_config_fetch_retry_mintimeout set "npm_config_fetch_retry_mintimeout=20000"
if not defined npm_config_fetch_retry_maxtimeout set "npm_config_fetch_retry_maxtimeout=120000"
echo       Mirror    registry=%NPM_CONFIG_REGISTRY%
echo                 electron=%ELECTRON_MIRROR%
:run_with_network_env_exec
call %*
set "CMD_EXIT=%ERRORLEVEL%"
endlocal & exit /b %CMD_EXIT%

:show_help
echo HBS ^(HongBaoShu^) - Development Workbench Launcher
echo.
echo Usage:
echo   %HBS_SCRIPT_NAME% [options]
echo.
echo Options:
echo   --check         Run environment and dependency checks without launching
echo   --ci            Force clean dependency sync ^(npm ci^) before launching
echo   --mirror        Use China mirrors ^(npmmirror^) for install/repair steps only
echo   --minimal       Launch minimal frontend ^(npm run dev:frontend:minimal^)
echo   --electron-dev  Build and launch packaged-style Electron dev app
echo   --no-pause      Do not pause for keypress on error
echo   -h, --help      Show this help message
echo.
echo Environment:
echo   HBS_USE_MIRROR=1  Same as --mirror
echo   HBS_NO_PAUSE=1    Same as --no-pause ^(auto-enabled when CI is set^)
echo.
echo Documentation:
echo   See README.md and CONTRIBUTING.md for toolchain and verification details.
set "EXIT_CODE=0"
goto :exit_now

:fail
if not defined EXIT_CODE set "EXIT_CODE=1"
if not "%HBS_NO_PAUSE%"=="1" (
    echo.
    pause
)

:exit_now
if not defined EXIT_CODE set "EXIT_CODE=0"
popd >nul 2>nul
endlocal & exit /b %EXIT_CODE%
