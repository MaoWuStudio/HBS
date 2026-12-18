# SPDX-License-Identifier: MPL-2.0
param(
    [Parameter(Mandatory=$true)][string]$RuntimeDirectory,
    [Parameter(Mandatory=$true)][string]$ComponentDirectory,
    [switch]$ProbeOnly
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
trap { @{status='failed'; error=$_.Exception.Message} | ConvertTo-Json -Compress; exit 1 }
$parent = [IO.Path]::GetFullPath($RuntimeDirectory).TrimEnd('\', '/')
$lockPath = Join-Path $PSScriptRoot 'collabora-lock.json'
$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
function Hash([string]$file) {
    $stream = [IO.File]::OpenRead($file)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose(); $stream.Dispose() }
}
$lockHash = Hash $lockPath
$architecture = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$artifact = $lock.architectures.$architecture
if (-not $artifact) { throw "当前架构 $architecture 的 HBS 文档渲染组件尚未准备。" }
if ($lock.schemaVersion -ne 2 -or $lock.deployment -ne 'hbs-collabora-zip-v1' -or $artifact.sha256 -notmatch '^[a-f0-9]{64}$' -or $artifact.filesSha256 -notmatch '^[a-f0-9]{64}$' -or $lock.sourceLockSha256 -notmatch '^[a-f0-9]{64}$') { throw 'HBS 文档组件锁文件无效。' }
if ([IO.Path]::GetFileName($artifact.filename) -ne $artifact.filename -or [IO.Path]::GetFileName($lock.version) -ne $lock.version) { throw 'HBS 文档组件名称无效。' }
$destination = Join-Path $parent ('collabora-' + $lock.version + '-' + $architecture + '-' + $lockHash.Substring(0,12))
$executable = Join-Path $destination 'program\COConvert.exe'
$marker = Join-Path $destination 'hbs-component.json'
function Ready([bool]$reused) {
    @{status='ready'; root=$destination; executable=$executable; version=$lock.version; lockSha256=$lockHash; reused=$reused} | ConvertTo-Json -Compress
}
function VerifyFiles([string]$directory) {
    if (((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Get-ChildItem -LiteralPath $directory -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1)) { throw '文档组件路径经过链接，已有文件已保留。' }
    $manifestPath = Join-Path $directory 'hbs-files.json'
    if ((Hash $manifestPath) -ne $artifact.filesSha256) { throw '文档组件文件清单校验失败，已有文件已保留。' }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 1 -or $manifest.sourceLockSha256 -ne $lock.sourceLockSha256) { throw '文档组件来源身份不匹配。' }
    $prefix = [IO.Path]::GetFullPath($directory).TrimEnd('\') + '\'
    $known = @{}
    foreach ($file in $manifest.files) {
        $target = [IO.Path]::GetFullPath((Join-Path $directory $file.path))
        if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or $file.sha256 -notmatch '^[a-f0-9]{64}$' -or $known.ContainsKey($target)) { throw '文档组件文件清单包含无效路径或重复项。' }
        if ((Hash $target) -ne $file.sha256) { throw "文档组件文件校验失败：$($file.path)。已有文件已保留。" }
        $known[$target] = $true
    }
    foreach ($file in Get-ChildItem -LiteralPath $directory -Recurse -File -Force) {
        if ($file.FullName -eq $manifestPath -or $file.FullName -eq (Join-Path $directory 'hbs-component.json')) { continue }
        if (-not $known.ContainsKey($file.FullName)) { throw "文档组件含有未确认文件：$($file.Name)。已有文件已保留。" }
    }
    foreach ($file in @('program/COConvert.exe','program/mergedlo.dll','license.txt','hbs-build.json') + @($lock.runtimeLibraries | ForEach-Object { 'program/' + $_ })) {
        if (-not $known.ContainsKey([IO.Path]::GetFullPath((Join-Path $directory $file)))) { throw "文档组件缺少必要文件：$file。" }
    }
    $build = Get-Content -LiteralPath (Join-Path $directory 'hbs-build.json') -Raw | ConvertFrom-Json
    if ($build.sourceLockSha256 -ne $lock.sourceLockSha256 -or $build.componentRevision -ne $lock.version -or $build.architecture -ne $architecture) { throw '文档组件构建身份不匹配。' }
}
if (Test-Path -LiteralPath $marker) {
    $record = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
    if ($record.lockSha256 -ne $lockHash -or $record.archiveSha256 -ne $artifact.sha256) { throw '文档组件缓存身份已改变，已有文件已保留。' }
    VerifyFiles $destination
    Ready $true
    exit 0
}
if ($ProbeOnly) { @{status='missing'} | ConvertTo-Json -Compress; exit 0 }
if (Test-Path -LiteralPath $destination) { throw "文档组件目录尚未完整准备，已保留供诊断：$destination" }
$archive = Join-Path ([IO.Path]::GetFullPath($ComponentDirectory)) $artifact.filename
if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw "HBS 文档渲染组件尚未随应用准备完成，原文件未修改。缺少组件：$($artifact.filename)" }
if ((Hash $archive) -ne $artifact.sha256) { throw 'HBS 文档组件归档校验失败，未加载该组件。' }
[IO.Directory]::CreateDirectory($parent) | Out-Null
$stage = Join-Path $parent ('.collabora-' + [Guid]::NewGuid().ToString('N'))
# The pinned conversion component is verified before extraction. No MSI installation,
# user Office discovery, file association, system DLL or profile modification.
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
    VerifyFiles $stage
    @{lockSha256=$lockHash; version=$lock.version; architecture=$architecture; archiveSha256=$artifact.sha256; sourceLockSha256=$lock.sourceLockSha256; repository=$lock.repository; commit=$lock.commit} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stage 'hbs-component.json') -Encoding UTF8
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($stage)) -ne $parent -or [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($destination)) -ne $parent) { throw '文档组件临时路径超出所属目录。' }
    [IO.Directory]::Move($stage, $destination)
} catch { throw "文档组件准备失败，临时文件已保留：$stage。$($_.Exception.Message)" }
Ready $false
