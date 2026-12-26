// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

// Restart Manager can identify a locker whose executable lives outside node_modules.
// Ask only for the affected process list; the launcher never stops a process.
const lockOwners = `
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class FileLockOwners {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessInfo {
    public int Pid;
    public System.Runtime.InteropServices.ComTypes.FILETIME Started;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public uint Type, Status, Session;
    public int Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmRegisterResources(uint session, uint count, string[] files, uint apps, IntPtr processes, uint services, IntPtr names);
  [DllImport("rstrtmgr.dll")]
  static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] list, out uint reasons);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint session);

  public static int[] Query(string[] files) {
    uint session, count = 0, needed, reasons;
    int status = RmStartSession(out session, 0, new StringBuilder(33));
    if (status != 0) throw new Win32Exception(status);
    try {
      status = RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero);
      if (status != 0) throw new Win32Exception(status);
      ProcessInfo[] list = null;
      while ((status = RmGetList(session, out needed, ref count, list, out reasons)) == 234) {
        list = new ProcessInfo[needed];
        count = needed;
      }
      if (status != 0) throw new Win32Exception(status);
      int[] ids = new int[count];
      for (int i = 0; i < count; i++) ids[i] = list[i].Pid;
      return ids;
    } finally { RmEndSession(session); }
  }
}
'@
$owners = [FileLockOwners]::Query([string[]](ConvertFrom-Json $env:HBS_LOCK_FILES))
`

function probe(file, locks) {
  try {
    const fd = fs.openSync(file, 'r+')
    fs.closeSync(fd)
  } catch (error) {
    if (error.code !== 'ENOENT') locks.set(file, error.code)
  }
}

function checkLocks(root) {
  if (process.platform !== 'win32' || !fs.existsSync(root)) return []
  const locks = new Map()
  for (const file of ['electron/dist/electron.exe', 'electron/dist/resources/default_app.asar',
    'better-sqlite3/build/Debug/better_sqlite3.node', 'better-sqlite3/build/Release/better_sqlite3.node']) {
    probe(path.join(root, file), locks)
  }
  const prebuilds = path.join(root, 'better-sqlite3/prebuilds')
  if (fs.existsSync(prebuilds)) {
    for (const entry of fs.readdirSync(prebuilds, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.node')) probe(path.join(entry.parentPath, entry.name), locks)
    }
  }
  const problems = Array.from(locks, ([file, code]) => code + ': ' + file)
  const query = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    '$owners = @()',
    locks.size ? 'try { ' + lockOwners + ' } catch { Write-Output $_.Exception.Message }' : '',
    'Get-CimInstance Win32_Process -Property ProcessId,Name,ExecutablePath | Where-Object { $owners -contains $_.ProcessId -or ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:HBS_MODULES_PREFIX,[StringComparison]::OrdinalIgnoreCase)) } | ForEach-Object { "PID $($_.ProcessId) $($_.Name) $($_.ExecutablePath)" }',
  ].join('\n')
  const storePwsh = path.join(process.env.LOCALAPPDATA, 'Microsoft/WindowsApps/pwsh.exe')
  const shell = process.argv[2] || (fs.existsSync(storePwsh) ? storePwsh : path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'))
  try {
    const rows = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(query, 'utf16le').toString('base64')], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, HBS_MODULES_PREFIX: fs.realpathSync.native(root) + path.sep, HBS_LOCK_FILES: JSON.stringify([...locks.keys()]) },
    }).trim()
    if (rows) problems.push(rows)
  } catch (error) { problems.push('进程占用查询失败：' + error.message) }
  return problems
}

try {
  const problems = checkLocks(path.resolve(__dirname, '../../node_modules'))
  if (problems.length) throw new Error(problems.join('\n'))
} catch (error) {
  console.error(error.message)
  console.error('依赖同步已中止。请退出系统托盘中的鸿宝书并关闭占用此目录的 electron.exe 或其他进程后重试。')
  process.exitCode = 1
}
