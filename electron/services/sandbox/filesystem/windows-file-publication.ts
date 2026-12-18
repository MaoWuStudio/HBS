// SPDX-License-Identifier: MPL-2.0
import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const MOVE_WITHOUT_REPLACEMENT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Resolve only this shell's built-in JSON cmdlets, without scanning the module catalog on first use.
$PSModuleAutoLoadingPreference = 'None'
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  [System.IO.File]::Move([string]$request.source, [string]$request.destination)
  [Console]::Out.Write('moved')
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().Message)
  exit 1
}
`

/** Same-directory publication on Windows volumes that do not support hard links. */
export function moveWindowsFileWithoutReplacement(source: string, destination: string): void {
  // Follow the existing secret-store hardener's System32-only shell selection;
  // never resolve a workspace executable or search the user's PATH.
  const windowsRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim()
  if (!windowsRoot || !path.win32.isAbsolute(windowsRoot)) {
    throw new Error('Windows system root is unavailable for file publication.')
  }
  const powershellPath = path.win32.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (fs.realpathSync.native(powershellPath).toLowerCase() !== powershellPath.toLowerCase()
      || !fs.lstatSync(powershellPath).isFile()) {
    throw new Error('Trusted Windows PowerShell is unavailable for file publication.')
  }
  const result = childProcess.spawnSync(powershellPath, [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(MOVE_WITHOUT_REPLACEMENT_SCRIPT, 'utf16le').toString('base64'),
  ], {
    input: JSON.stringify({ source: path.toNamespacedPath(source), destination: path.toNamespacedPath(destination) }),
    encoding: 'utf8',
    env: {
      SystemRoot: windowsRoot,
      WINDIR: windowsRoot,
      PATH: '',
      PSModulePath: path.win32.join(path.win32.dirname(powershellPath), 'Modules'),
      ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
      ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    },
    cwd: path.dirname(powershellPath),
    shell: false,
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0 || result.stdout !== 'moved') {
    throw new Error(result.stderr.trim() || 'Windows file publication acknowledgement was unavailable.')
  }
}
