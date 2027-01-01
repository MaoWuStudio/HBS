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
rem Pass options as data. Both shells run the same embedded script after the marker.
set "HBS_LAUNCH_FILE=%~f0"
set HBS_LAUNCH_ARGS=%*
set "HBS_LAUNCH_COMMAND=$source = [IO.File]::ReadAllText($env:HBS_LAUNCH_FILE); . ([scriptblock]::Create(($source -split '(?m)^:powershell\r?$', 2)[1]))"
"%HBS_LAUNCH_SHELL%" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "%HBS_LAUNCH_COMMAND%"
set "HBS_EXIT=%ERRORLEVEL%"
popd
endlocal & exit /b %HBS_EXIT%

:powershell
# Windows development launcher. Keep the bootstrap compatible with fresh Windows installations.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$launcherPath = $env:HBS_LAUNCH_FILE
$launcher = [IO.Path]::GetFileName($launcherPath)
$root = [IO.Path]::GetDirectoryName($launcherPath)
$launchCommand = $env:HBS_LAUNCH_COMMAND
$options = [regex]::Matches([string]$env:HBS_LAUNCH_ARGS, '"[^"]*"|\S+')
$env:HBS_LAUNCH_FILE = $env:HBS_LAUNCH_ARGS = $env:HBS_LAUNCH_COMMAND = $null
$mode = 'dev'
$checkOnly = $false
$forceInstall = $false
$mirror = $env:HBS_USE_MIRROR -eq '1'
$noPause = $env:HBS_NO_PAUSE -eq '1' -or [bool]$env:CI
$exitCode = 1

foreach ($match in $options) {
    $option = $match.Value.Trim('"')
    switch ($option) {
        '--check'        { $checkOnly = $true; $noPause = $true }
        '--ci'           { $forceInstall = $true }
        '--install'      { $forceInstall = $true }
        '--mirror'       { $mirror = $true }
        '--minimal'      { $mode = 'dev:frontend:minimal' }
        '--electron-dev' { $mode = 'electron:dev' }
        '--no-pause'     { $noPause = $true }
        { $_ -in '--help', '-h', '/?' } {
            Write-Host @"
HBS (HongBaoShu) - Development Workbench
Usage: $launcher [options]

  --check         Check tools and dependencies without installing or launching
  --ci, --install Force a clean dependency sync before launching
  --mirror        Use China mirrors for dependency sync and Electron repair
  --minimal       Run the minimal frontend
  --electron-dev  Build and launch the Electron development app
  --no-pause      Do not wait for input on failure
  -h, --help      Show this help

Environment: HBS_USE_MIRROR=1, HBS_NO_PAUSE=1
"@
            exit 0
        }
        default {
            Write-Host "[ERROR] Unknown option: $option. Run $launcher --help."
            exit 2
        }
    }
}

function Invoke-DependencyCommand([string[]]$Arguments) {
    $network = @{
        NPM_CONFIG_REGISTRY = 'https://registry.npmmirror.com/'
        ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
        ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
        npm_config_fetch_retries = '5'
        npm_config_fetch_retry_mintimeout = '20000'
        npm_config_fetch_retry_maxtimeout = '120000'
    }
    $added = @()
    try {
        if ($mirror) {
            foreach ($key in $network.Keys) {
                if (![Environment]::GetEnvironmentVariable($key)) {
                    [Environment]::SetEnvironmentVariable($key, $network[$key])
                    $added += $key
                }
            }
        }
        & npm.cmd @Arguments
        if ($LASTEXITCODE -ne 0) {
            $script:exitCode = $LASTEXITCODE
            throw "npm $Arguments failed with exit code $exitCode. Check file locks or retry with --mirror."
        }
    } finally {
        foreach ($key in $added) { [Environment]::SetEnvironmentVariable($key, $null) }
    }
}

function Get-ElectronVersion {
    if (Test-Path -LiteralPath 'node_modules/electron/package.json') {
        & node -e "if (require('fs').existsSync(require('./node_modules/electron'))) console.log(require('./node_modules/electron/package.json').version)" 2>$null
    }
}

function Get-DependencyIssue {
    if ($forceInstall) { return 'clean sync requested' }
    if (!(Test-Path -LiteralPath 'node_modules')) { return 'node_modules is missing' }
    foreach ($file in 'node_modules/.package-lock.json', 'node_modules/electron/package.json') {
        if (!(Test-Path -LiteralPath $file)) { return "$file is missing" }
    }
    if ([IO.File]::GetLastWriteTimeUtc("$root\package-lock.json") -gt
        [IO.File]::GetLastWriteTimeUtc("$root\node_modules\.package-lock.json")) {
        return 'package-lock.json is newer than node_modules'
    }
}

Push-Location -LiteralPath $root
try {
    $env:HBS_LAUNCH_SHELL = $null
    $env:PYTHONUTF8 = '1'
    $env:NODE_DISABLE_COLORS = '0'
    $env:ELECTRON_RUN_AS_NODE = $null
    $env:POWERSHELL_UPDATECHECK = 'Off'
    $manifest = Get-Content -LiteralPath 'package.json' -Raw -Encoding UTF8 | ConvertFrom-Json
    $revision = ''
    if ((Test-Path -LiteralPath '.git') -and (Get-Command git.exe -ErrorAction SilentlyContinue)) {
        $branch = & git.exe branch --show-current 2>$null
        $commit = & git.exe rev-parse --short=7 HEAD 2>$null
        if (!$branch) { $branch = 'detached' }
        if ($commit) { $revision = " ($branch @ $commit)" }
    }
    Write-Host "HBS dev$revision - $root"
    $action = if ($checkOnly) { 'Check' } else { "npm run $mode" }
    $title = "HBS | PowerShell $($PSVersionTable.PSVersion) | $action"
    $Host.UI.RawUI.WindowTitle = $title
    Write-Host $title
    Write-Host "      Shell     $PSHOME"
    Write-Host '[1/3] Runtime environment'
    $nodeVersion = & node --version
    $npmVersion = & npm.cmd --version
    $v = [version]($nodeVersion.TrimStart('v').Split('-')[0])
    $nodeOK = ($v.Major -eq 22 -and $v -ge [version]'22.22.2') -or
              ($v.Major -eq 24 -and $v -ge [version]'24.15.0') -or $v -ge [version]'26.15.1'
    $npmOK = [int]$npmVersion.Split('.')[0] -ge 10
    if ($nodeOK) { Write-Host "      Node.js   OK    $nodeVersion" }
    else { Write-Host "      Node.js   FAIL  $nodeVersion (required: $($manifest.engines.node))" }
    if ($npmOK) { Write-Host "      npm       OK    $npmVersion" }
    else { Write-Host "      npm       FAIL  $npmVersion (required: $($manifest.engines.npm))" }
    $failed = !$nodeOK -or !$npmOK
    if ($failed -and !$checkOnly) { throw 'Install a supported Node.js and npm version. See CONTRIBUTING.md.' }

    Write-Host '[2/3] Dependencies and Electron runtime'
    $issue = Get-DependencyIssue
    if (!$issue) {
        Write-Host '      Packages  OK    dependencies synced'
    } elseif ($checkOnly) {
        Write-Host "      Packages  FAIL  $issue"
        $failed = $true
    } else {
        & node scripts/checks/check-node-modules-locks.cjs (Get-Process -Id $PID).Path
        if ($LASTEXITCODE -ne 0) {
            $exitCode = $LASTEXITCODE
            throw 'Dependency sync stopped before npm could change node_modules.'
        }
        $install = if (Test-Path -LiteralPath 'package-lock.json') { 'ci' } else { 'install' }
        Write-Host "      Packages  SYNC  $issue. Running npm $install..."
        Invoke-DependencyCommand $install
        Write-Host '      Packages  OK    dependencies synced'
    }
    $electron = Get-ElectronVersion
    if (!$electron -and !$checkOnly) {
        Write-Host '      Electron  SYNC  running npm rebuild electron...'
        Invoke-DependencyCommand @('rebuild', 'electron')
        $electron = Get-ElectronVersion
    }
    if ($electron) { Write-Host "      Electron  OK    v$electron" }
    else { Write-Host '      Electron  FAIL  runtime binary missing or incomplete'; $failed = $true }
    if ($failed) { throw "Preflight checks failed. See CONTRIBUTING.md or run $launcher --ci." }

    $prepare = 'scripts/build/prepare-bundled-powershell.cjs'
    $ready = & node.exe $prepare --print-ready
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the bundled PowerShell runtime.' }
    if ($checkOnly) {
        if (!$ready) { throw 'Bundled PowerShell is missing or outdated. Run npm run prepare:powershell.' }
        Write-Host "[OK] All preflight checks passed. Bundled shell: $ready"
        exit 0
    }

    if (!$ready) {
        Write-Host '      PowerShell  SYNC  preparing the pinned HBS runtime...'
        & node.exe $prepare
        if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the bundled PowerShell runtime.' }
        $ready = & node.exe $prepare --print-ready
        if (!$ready -or $LASTEXITCODE -ne 0) { throw 'Bundled PowerShell verification failed.' }
    }
    $pwsh = [IO.Path]::GetFullPath((Join-Path $root $ready))
    if ((Join-Path $PSHOME 'pwsh.exe') -ne $pwsh) {
        # The bootstrap already handled --ci. Only forward the selected launch mode.
        $forward = @('--no-pause')
        if ($mode -eq 'dev:frontend:minimal') { $forward += '--minimal' }
        if ($mode -eq 'electron:dev') { $forward += '--electron-dev' }
        $env:HBS_LAUNCH_FILE = $launcherPath
        $env:HBS_LAUNCH_ARGS = $forward -join ' '
        $env:HBS_LAUNCH_COMMAND = $launchCommand
        & $pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -Command $launchCommand
        $exitCode = $LASTEXITCODE
    } else {
        $env:PATH = "$PSHOME;$env:PATH"
        $env:HBS_DEV_LAUNCHER_TITLE = $title
        Write-Host "[3/3] Launching workbench (npm run $mode)"
        # Keep the scripts' own output without npm's package@version banners.
        & npm.cmd --silent run $mode
        $exitCode = $LASTEXITCODE
        if ($exitCode -in -1073741510, 3221225786) {
            Write-Host '[INFO] Workbench stopped by user.'
            $exitCode = 0
        } elseif ($exitCode -in -536870904, 3758096392) {
            throw "Workbench ran out of memory (0xE0000008). Check the Electron and V8 diagnostics above."
        } elseif ($exitCode -ne 0) {
            throw "Workbench exited with code $exitCode. Check Rust and VS Build Tools, or run npm run rebuild:native for an Electron SQLite mismatch."
        }
    }
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)"
} finally {
    Pop-Location
}
if ($exitCode -ne 0 -and !$noPause -and ![Console]::IsInputRedirected) {
    $null = Read-Host 'Press Enter to close'
}
exit $exitCode
