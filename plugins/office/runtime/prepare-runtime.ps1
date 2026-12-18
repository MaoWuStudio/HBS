# SPDX-License-Identifier: MPL-2.0
param(
    [string]$RuntimeDirectory,
    [string]$DownloadDirectory,
    [switch]$ProbeOnly
)
$ErrorActionPreference = 'Stop'
$officeUtf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $officeUtf8
$OutputEncoding = $officeUtf8
$runtimePhase = 'inspect'
trap {
    @{ status = 'failed'; phase = $runtimePhase; error = $_.Exception.Message; runtimeDirectory = $RuntimeDirectory;
       nextAction = 'HBS owns document runtime preparation. Check the actual connection/cache error and retry through HBS after conditions change. Keep existing files for diagnosis; do not switch global Python or change command/sandbox permissions.' } | ConvertTo-Json -Compress
    exit 1
}
if (-not $RuntimeDirectory) { $RuntimeDirectory = $env:HBS_OFFICE_RUNTIME_DIRECTORY }
if (-not $RuntimeDirectory) { throw 'An HBS-managed RuntimeDirectory is required. Read the document skill in HBS to prepare/reuse its shared runtime; do not install into each workspace.' }
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Get-ArchiveSha256([string]$FilePath) {
    $stream = [IO.File]::OpenRead($FilePath)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose(); $stream.Dispose() }
}
$lockPath = Join-Path $PSScriptRoot 'runtime-lock.json'
$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
$lockHash = Get-ArchiveSha256 $lockPath
$architecture = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$distribution = $lock.architectures.$architecture
if ($lock.schemaVersion -ne 1 -or $null -eq $distribution) { throw 'Unsupported Office runtime lock or architecture.' }
$parent = [IO.Path]::GetFullPath($RuntimeDirectory)
$destination = Join-Path $parent ('python-' + $lock.pythonVersion + '-' + $architecture + '-' + $lockHash.Substring(0, 12))
if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($destination)) -ne $parent.TrimEnd('\', '/')) { throw 'Runtime destination escaped its parent.' }
$ready = Join-Path $destination 'hbs-runtime.json'
if (Test-Path -LiteralPath $ready) {
    $record = Get-Content -LiteralPath $ready -Raw | ConvertFrom-Json
    if ($record.lockSha256 -ne $lockHash) { throw 'Existing Office runtime identity does not match its lock.' }
    $python = Join-Path $destination 'python.exe'
    & $python -c 'import docx,openpyxl,pptx,pypdfium2,PIL,lxml,xlsxwriter,pypdf,reportlab,fontTools; from Crypto.Cipher import AES' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Existing Office runtime cannot load its libraries. Keep it for diagnosis and prepare a different RuntimeDirectory.' }
    foreach ($asset in $lock.assets) {
        if ((Get-ArchiveSha256 (Join-Path $destination $asset.path)) -ne $asset.sha256) { throw 'Existing document font/license does not match its lock.' }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $destination 'fonts/NotoSansSC-Regular.ttf'))) { throw 'The prepared regular document font is missing.' }
    @{ status = 'ready'; python = $python; root = $destination; architecture = $architecture; pythonVersion = $lock.pythonVersion; lockSha256 = $lockHash; reused = $true } | ConvertTo-Json -Compress
    exit 0
}
if ($ProbeOnly) {
    @{ status = 'missing'; runtimeDirectory = $parent; root = $destination; architecture = $architecture; pythonVersion = $lock.pythonVersion; lockSha256 = $lockHash; reused = $false } | ConvertTo-Json -Compress
    exit 0
}
if (Test-Path -LiteralPath $destination) { throw 'Runtime target exists without a completion record. Choose a different RuntimeDirectory; existing files were retained.' }
[IO.Directory]::CreateDirectory($parent) | Out-Null
$runtimePhase = 'prepare'
$DownloadDirectory = if ($DownloadDirectory) { $DownloadDirectory } else { $env:HBS_OFFICE_DOWNLOAD_CACHE }
$cache = if ($DownloadDirectory) { [IO.Path]::GetFullPath($DownloadDirectory) } else { Join-Path $parent 'downloads' }
[IO.Directory]::CreateDirectory($cache) | Out-Null
$stage = Join-Path $parent ('.preparing-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($stage) | Out-Null

function Get-LockedArchive($artifact) {
    $filename = [string]$artifact.filename
    if ([IO.Path]::GetFileName($filename) -ne $filename -or $filename.Contains('..')) { throw 'Invalid locked archive name.' }
    $archivePath = Join-Path $cache $filename
    if (-not (Test-Path -LiteralPath $archivePath)) {
        $uri = [Uri]$artifact.url
        if ($uri.Scheme -ne 'https') { throw 'Runtime downloads require HTTPS.' }
        $download = $archivePath + '.' + [Guid]::NewGuid().ToString('N') + '.partial'
        try { Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $download }
        catch { throw "Document runtime download failed for $filename ($($uri.Host)): $($_.Exception.Message). No complete runtime was published." }
        if ((Get-ArchiveSha256 $download) -ne $artifact.sha256) { throw "Download hash mismatch: $filename. The partial file was retained for diagnosis." }
        try { [IO.File]::Move($download, $archivePath) } catch { if (-not (Test-Path -LiteralPath $archivePath)) { throw } }
    }
    if ((Get-ArchiveSha256 $archivePath) -ne $artifact.sha256) { throw "Cached archive hash mismatch: $filename" }
    return $archivePath
}

function Expand-LockedArchive([string]$archivePath, [string]$targetDirectory) {
    [IO.Directory]::CreateDirectory($targetDirectory) | Out-Null
    $prefix = [IO.Path]::GetFullPath($targetDirectory).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        foreach ($entry in $zip.Entries) {
            $relative = $entry.FullName.Replace('/', [IO.Path]::DirectorySeparatorChar)
            # Wheel purelib/platlib contents belong directly in site-packages.
            $relative = $relative -replace '^[^\\/]+\.data[\\/](purelib|platlib)[\\/]', ''
            $target = [IO.Path]::GetFullPath((Join-Path $targetDirectory $relative))
            if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Archive member escaped its runtime directory.' }
            if ($entry.FullName.EndsWith('/')) { [IO.Directory]::CreateDirectory($target) | Out-Null; continue }
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
        }
    } finally { $zip.Dispose() }
}

Expand-LockedArchive (Get-LockedArchive $distribution.python) $stage
$site = Join-Path $stage 'Lib\site-packages'
foreach ($wheel in $distribution.wheels) { Expand-LockedArchive (Get-LockedArchive $wheel) $site }
foreach ($asset in $lock.assets) {
    $target = [IO.Path]::GetFullPath((Join-Path $stage $asset.path))
    if (-not $target.StartsWith($stage.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Runtime asset escaped its directory.' }
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    [IO.File]::Copy((Get-LockedArchive $asset), $target, $false)
}
$versionDigits = ($lock.pythonVersion.Split('.')[0..1] -join '')
[IO.File]::WriteAllText((Join-Path $stage ('python' + $versionDigits + '._pth')), "python$versionDigits.zip`n.`nLib\site-packages`nimport site`n", [Text.UTF8Encoding]::new($false))
$python = Join-Path $stage 'python.exe'
& $python -c 'import docx,openpyxl,pptx,pypdfium2,PIL,lxml,xlsxwriter,pypdf,reportlab,fontTools; from Crypto.Cipher import AES' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Office libraries could not load. Incomplete runtime retained at $stage" }
# ReportLab uses a variable font's default instance (Noto Sans SC defaults to Thin).
# Materialize Regular once so Chinese document text is legible without font setup.
$fontProgram = @'
from pathlib import Path
import sys
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
root = Path(sys.argv[1]) / 'fonts'
with TTFont(root / 'NotoSansSC.ttf', recalcTimestamp=False) as font:
    instantiateVariableFont(font, {'wght': 400}, inplace=True)
    font.save(root / 'NotoSansSC-Regular.ttf')
'@
& $python -c $fontProgram $stage | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Document font preparation failed. Incomplete runtime retained at $stage" }
@{ lockSha256 = $lockHash; architecture = $architecture; pythonVersion = $lock.pythonVersion; wheels = $distribution.wheels } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $stage 'hbs-runtime.json') -Encoding UTF8
if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($stage)) -ne $parent.TrimEnd('\', '/')) { throw 'Unexpected staging directory.' }
[IO.Directory]::Move($stage, $destination)
@{ status = 'ready'; python = (Join-Path $destination 'python.exe'); root = $destination; architecture = $architecture; pythonVersion = $lock.pythonVersion; lockSha256 = $lockHash; reused = $false } | ConvertTo-Json -Compress
