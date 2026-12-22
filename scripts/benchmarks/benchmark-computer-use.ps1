# SPDX-License-Identifier: MPL-2.0
# Run after npm run build:computer-use-sidecar. Never switch the interactive desktop.
param([ValidateRange(1, [int]::MaxValue)][int]$Samples = 30)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$electron = (Resolve-Path -LiteralPath (Join-Path $repo 'node_modules/electron/dist/electron.exe')).Path
$entry = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'computer-use-fixture.cjs')).Path
$dir = Join-Path $repo ('.tmp/test-artifacts/cu-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
if (-not ('HbsBenchDesktop' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class HbsBenchDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Startup {
    public int cb;
    public string reserved, desktop, title;
    public int x, y, w, h, cols, rows, fill, flags;
    public short show, size;
    public IntPtr data, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Process { public IntPtr process, thread; public uint pid, tid; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attr);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string exe, System.Text.StringBuilder args, IntPtr a, IntPtr b,
    bool inherit, uint flags, IntPtr env, string dir, ref Startup startup, out Process process);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static void Run(string exe, string args, string dir) {
    var startup = new Startup { cb=Marshal.SizeOf(typeof(Startup)), desktop="HbsBench"+Guid.NewGuid().ToString("N") };
    var z = IntPtr.Zero;
    var desk = CreateDesktop(startup.desktop,z,z,0,0x1ff,z);
    if (desk == z) throw new Win32Exception();
    try {
      Process child;
      if (!CreateProcess(exe,new System.Text.StringBuilder(args),z,z,false,0x08000000,z,dir,ref startup,out child))
        throw new Win32Exception();
      CloseHandle(child.thread);
      try { WaitForSingleObject(child.process, uint.MaxValue); }
      finally { CloseHandle(child.process); }
    } finally { CloseDesktop(desk); }
  }
}
'@
}
$profile = Join-Path $dir 'profile'
if ($env:ELECTRON_RUN_AS_NODE) { throw 'Run the benchmark outside ELECTRON_RUN_AS_NODE.' }
[HbsBenchDesktop]::Run($electron, ('"{0}" "--user-data-dir={1}" --disable-gpu "{2}" --cu-samples={3}' -f $electron,$profile,$entry,$Samples), $dir)
$result = Get-Content -LiteralPath (Join-Path $dir 'result.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($result.error) { throw $result.error }
$result.summary | Format-Table -AutoSize
Write-Output (Join-Path $dir 'result.json')
$actual = (Resolve-Path -LiteralPath $profile).Path
if ($actual -eq $profile -and (Split-Path $actual -Parent) -eq $dir -and !(Get-Item -LiteralPath $actual).LinkType) {
  Remove-Item -LiteralPath $actual -Recurse -Force
}
