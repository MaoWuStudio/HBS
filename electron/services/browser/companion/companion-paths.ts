// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export function localPath(value: string) {
  if (!path.isAbsolute(value) || /^(?:\\\\|\/\/)/u.test(value) || value.split(/[\\/]/u).includes('..')) throw new Error('companion_path_invalid')
  let current = path.parse(value).root
  for (const part of value.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || stat && !stat.isFile() && !stat.isDirectory()) throw new Error('companion_path_redirected')
    if (stat && process.platform === 'win32' && fs.realpathSync.native(current).toLowerCase() !== current.toLowerCase()) throw new Error('companion_path_redirected')
  }
  return value
}
const WINDOWS_ACL_TIMEOUT_MS = 15_000
let currentWindowsSid: string | undefined

export function secureDirectory(directory: string) {
  fs.mkdirSync(localPath(directory), { recursive: true, mode: 0o700 })
  localPath(directory)
  if (process.platform !== 'win32') {
    if (fs.statSync(directory).uid !== process.getuid?.()) throw new Error('companion_directory_owner')
    fs.chmodSync(directory, 0o700)
    return
  }
  const windowsRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim()
  if (windowsRoot && path.win32.isAbsolute(windowsRoot) && !/[?*]/u.test(directory)) {
    const system32 = path.join(windowsRoot, 'System32')
    const options = { encoding: 'utf8', windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS } as const
    try {
      if (!currentWindowsSid) {
        const user = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
        currentWindowsSid = /,"(S-1-(?:\d+-)*\d+)"\s*$/iu.exec(user)?.[1]
      }
      if (currentWindowsSid) {
        const expected = [
          `D:P(A;OICI;FA;;;${currentWindowsSid})`,
          `D:PAI(A;OICI;FA;;;${currentWindowsSid})`,
        ]
        const current = execFileSync(path.join(system32, 'cacls.exe'), [directory, '/S'], options)
        const currentDacl = /"(D:[^"]+)"\s*$/u.exec(current)?.[1]
        if (currentDacl && expected.includes(currentDacl)) return
        execFileSync(
          path.join(system32, 'cacls.exe'),
          [directory, '/L', `/S:D:P(A;OICI;FA;;;${currentWindowsSid})`],
          { ...options, input: 'Y\r\n', stdio: ['pipe', 'ignore', 'pipe'] },
        )
        const applied = execFileSync(path.join(system32, 'cacls.exe'), [directory, '/S'], options)
        const appliedDacl = /"(D:[^"]+)"\s*$/u.exec(applied)?.[1]
        if (appliedDacl && expected.includes(appliedDacl)) return
      }
    } catch { /* Fall back to .NET Directory.SetAccessControl below. */ }
  }
  if (!windowsRoot || !path.win32.isAbsolute(windowsRoot)) throw new Error('companion_directory_acl')
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    '$p=$env:HBS_COMPANION_DIRECTORY',
    'for ($dir=[IO.DirectoryInfo]::new($p); $null -ne $dir; $dir=$dir.Parent) { if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "companion_path_redirected" } }',
    '$identity=[Security.Principal.WindowsIdentity]::GetCurrent()',
    '$sid=$identity.User',
    '$current=[IO.Directory]::GetAccessControl($p)',
    '$owner=$current.GetOwner([Security.Principal.SecurityIdentifier])',
    "if ($owner -ne $sid -and ($null -eq $identity.Owner -or $owner -ne $identity.Owner) -and $owner.Value -ne 'S-1-5-32-544' -and $owner.Value -ne 'S-1-5-18') { throw 'companion_directory_owner' }",
    '$acl=New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true,$false)',
    '$rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)',
    '[void]$acl.AddAccessRule($rule)',
    '[System.IO.Directory]::SetAccessControl($p,$acl)',
    '$applied=[IO.Directory]::GetAccessControl($p)',
    '$rules=@($applied.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))',
    "if (!$applied.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid) { throw 'companion_directory_acl' }",
  ].join('\n')
  execFileSync(
    path.join(windowsRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', env: { ...process.env, HBS_COMPANION_DIRECTORY: directory }, stdio: ['ignore', 'ignore', 'pipe'], timeout: WINDOWS_ACL_TIMEOUT_MS, windowsHide: true },
  )
}
