// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export async function captureGrepDirectoryId(directory: string): Promise<string> {
  const stat = await fs.promises.lstat(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino
    || path.relative(directory, await fs.promises.realpath(directory)) !== '') throw new Error('Invalid grep input directory')
  // Match GetFileInformationByHandle, including creation FILETIME in case
  // an index is reused after its original object has been removed.
  const created = stat.birthtimeNs / 100n + 116444736000000000n
  return [stat.dev, stat.ino, created].map(n => n.toString(16)).join('.')
}

export function windowsGrepDirectoryName(pid: number, parentId: string, id: string): string {
  const binding = createHash('sha256').update([pid, parentId, id].join('\0')).digest('base64url')
  return 'hbs-structured-search-' + pid + '-' + binding
}

// Node exposes path-based rmdir on Windows. For abandoned directories the
// original creator is gone: pin the verified parent and delete the verified
// child by handle, without following a junction or reopening a mutable name.
const cleanupWorkerScript = String.raw`
$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class GrepInputDirectory {
  [StructLayout(LayoutKind.Sequential)]
  struct FileInfo {
    public uint Attributes;
    public FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll")]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte value, uint length);

  public static SafeFileHandle Open(string path, string id, bool delete) {
    // READ_ATTRIBUTES, optional DELETE, READ|WRITE sharing (pin against rename),
    // OPEN_EXISTING, BACKUP_SEMANTICS|OPEN_REPARSE_POINT.
    var handle = CreateFileW(path, delete ? 0x10080u : 0x80u, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    FileInfo info;
    if (!handle.IsInvalid && GetFileInformationByHandle(handle, out info)
        && (info.Attributes & 0x410) == 0x10
        && id == info.Volume.ToString("x") + "." + (((ulong)info.IndexHigh << 32) | info.IndexLow).ToString("x")
            + "." + (((ulong)(uint)info.Creation.dwHighDateTime << 32) | (uint)info.Creation.dwLowDateTime).ToString("x")
        && HasExpectedPath(handle, path)) return handle;
    handle.Dispose();
    return null;
  }
  static bool HasExpectedPath(SafeFileHandle handle, string expected) {
    uint size = GetFinalPathNameByHandleW(handle, null, 0, 0);
    if (size == 0 || size > Int32.MaxValue) return false;
    var path = new StringBuilder((int)size);
    uint length = GetFinalPathNameByHandleW(handle, path, size, 0);
    return length > 0 && length < size && String.Equals(path.ToString(), expected, StringComparison.OrdinalIgnoreCase);
  }
  public static void RemoveEmpty(string path, string id) {
    using (var handle = Open(path, id, true)) {
      if (handle == null) return;
      byte delete = 1;
      // FileDispositionInfo refuses a nonempty directory, including names
      // still pending deletion behind an external reader.
      if (!SetFileInformationByHandle(handle, 4, ref delete, 1)) {
        int code = Marshal.GetLastWin32Error();
        if (code != 2 && code != 3 && code != 5 && code != 32 && code != 145)
          throw new System.ComponentModel.Win32Exception(code);
      }
    }
  }
}
'@
while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ($line.Length -eq 0) { continue }
  $seq = 0
  try {
    $request = ConvertFrom-Json -InputObject $line
    $seq = [int]$request.seq
    $root = [GrepInputDirectory]::Open([string]$request.root, [string]$request.id, $false)
    if ($null -ne $root) {
      try {
        $failed = $false
        foreach ($child in @($request.children)) {
          if ($null -eq $child) { continue }
          try { [GrepInputDirectory]::RemoveEmpty(([string]$request.root + '\' + [string]$child.name), [string]$child.id) }
          catch { $failed = $true }
        }
        if ($failed) { throw 'Could not remove one or more abandoned grep directories.' }
      } finally { $root.Dispose() }
    }
    [Console]::Out.WriteLine(('{"seq":' + $seq + ',"ok":true}'))
  } catch {
    $errJson = ConvertTo-Json -InputObject ([string]$_.Exception.Message) -Compress
    [Console]::Out.WriteLine(('{"seq":' + $seq + ',"ok":false,"error":' + $errJson + '}'))
  }
  [Console]::Out.Flush()
}
`

const encodedCleanupWorkerScript = Buffer.from(cleanupWorkerScript, 'utf16le').toString('base64')
const CLEANUP_WORKER_IDLE_MS = 60_000

interface CleanupWorker {
  readonly shellKey: string
  readonly child: ChildProcessWithoutNullStreams
  readonly pending: Map<number, { resolve: () => void; reject: (error: Error) => void }>
  nextSeq: number
  stdoutBuffer: string
  stderrTail: string
  idleTimer: ReturnType<typeof setTimeout> | null
  closed: boolean
}

let activeCleanupWorker: CleanupWorker | null = null

function setWorkerReferenced(worker: CleanupWorker, referenced: boolean): void {
  if (referenced) {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = null
    }
    worker.child.ref()
    return
  }
  worker.child.unref()
  ;(worker.child.stdin as unknown as { unref?: () => void }).unref?.()
  ;(worker.child.stdout as unknown as { unref?: () => void }).unref?.()
  ;(worker.child.stderr as unknown as { unref?: () => void }).unref?.()
  if (!worker.closed && !worker.idleTimer) {
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null
      if (worker.pending.size === 0) retireCleanupWorker(worker)
    }, CLEANUP_WORKER_IDLE_MS)
    ;(worker.idleTimer as unknown as { unref?: () => void }).unref?.()
  }
}

function retireCleanupWorker(worker: CleanupWorker, failure?: Error): void {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer)
    worker.idleTimer = null
  }
  worker.closed = true
  if (activeCleanupWorker === worker) activeCleanupWorker = null
  if (failure && worker.pending.size > 0) {
    const entries = [...worker.pending.values()]
    worker.pending.clear()
    for (const entry of entries) entry.reject(failure)
  }
  try {
    worker.child.stdin.end()
  } catch {
    // Ignore already-closed stdin pipe.
  }
  worker.child.unref()
}

function acquireCleanupWorker(shell: string, system: string): CleanupWorker {
  const shellKey = [shell, system, process.env.TEMP ?? '', process.env.TMP ?? ''].join('\0')
  if (activeCleanupWorker && !activeCleanupWorker.closed && activeCleanupWorker.shellKey === shellKey) {
    return activeCleanupWorker
  }
  if (activeCleanupWorker) retireCleanupWorker(activeCleanupWorker)

  const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCleanupWorkerScript], {
    cwd: path.dirname(shell),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'), TEMP: process.env.TEMP, TMP: process.env.TMP },
  })
  const worker: CleanupWorker = {
    shellKey,
    child,
    pending: new Map(),
    nextSeq: 0,
    stdoutBuffer: '',
    stderrTail: '',
    idleTimer: null,
    closed: false,
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    worker.stderrTail = (worker.stderrTail + chunk).slice(-4_096)
  })
  child.stdout.on('data', (chunk: string) => {
    worker.stdoutBuffer += chunk
    let newline = worker.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = worker.stdoutBuffer.slice(0, newline).trim()
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newline + 1)
      newline = worker.stdoutBuffer.indexOf('\n')
      if (!line.startsWith('{"seq":')) continue
      let parsed: { seq?: unknown; ok?: unknown; error?: unknown }
      try {
        parsed = JSON.parse(line) as { seq?: unknown; ok?: unknown; error?: unknown }
      } catch {
        continue
      }
      if (typeof parsed.seq !== 'number') continue
      const entry = worker.pending.get(parsed.seq)
      if (!entry) continue
      worker.pending.delete(parsed.seq)
      if (worker.pending.size === 0) setWorkerReferenced(worker, false)
      if (parsed.ok === true) entry.resolve()
      else entry.reject(new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : 'Windows grep directory cleanup failed'))
    }
  })
  const handleExit = (error?: Error) => {
    const detail = worker.stderrTail.trim()
    retireCleanupWorker(
      worker,
      error ?? new Error(detail ? `Windows grep cleanup worker exited unexpectedly: ${detail}` : 'Windows grep cleanup worker exited unexpectedly'),
    )
  }
  child.on('error', (error) => handleExit(error))
  child.on('close', () => handleExit())
  child.stdin.on('error', (error) => handleExit(error))
  activeCleanupWorker = worker
  setWorkerReferenced(worker, false)
  return worker
}

export async function removeEmptyWindowsGrepDirectories(root: string, id: string, children: { name: string; id: string }[]): Promise<void> {
  const system = process.env.SystemRoot
  if (!system || !path.win32.isAbsolute(system)) throw new Error('Windows system directory unavailable')
  const shell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (path.relative(shell, fs.realpathSync.native(shell)) !== '' || !fs.lstatSync(shell).isFile()) throw new Error('Windows PowerShell unavailable')
  const worker = acquireCleanupWorker(shell, system)
  const seq = ++worker.nextSeq
  setWorkerReferenced(worker, true)
  await new Promise<void>((resolve, reject) => {
    worker.pending.set(seq, { resolve, reject })
    worker.child.stdin.write(
      JSON.stringify({ seq, root: path.toNamespacedPath(root), id, children }) + '\n',
      'utf8',
      (error) => {
        if (!error) return
        if (worker.pending.delete(seq)) {
          if (worker.pending.size === 0) setWorkerReferenced(worker, false)
          reject(error)
        }
      },
    )
  })
}
