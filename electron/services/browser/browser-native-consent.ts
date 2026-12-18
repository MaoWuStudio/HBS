// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { localPath, secureDirectory } from './companion/companion-paths'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import path from 'node:path'
import { promisify } from 'node:util'
import { systemPreferences, type BrowserWindow } from 'electron'
import { browserPlatform } from '../host/platform-composition'

const execute = promisify(execFile)
const prompt = '鸿宝书正在请求验证身份以填充或查看已保存的密码'
const consentSource = `using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Foundation;
using Windows.Security.Credentials.UI;
[ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
interface IConsentWindow {
  [return: MarshalAs(UnmanagedType.IInspectable)]
  object RequestVerificationForWindowAsync(IntPtr hwnd, [MarshalAs(UnmanagedType.HString)] string message, ref Guid iid);
}
public static class BrowserConsent {
  [DllImport("user32.dll")]
  static extern bool AllowSetForegroundWindow(int processId);

  public static int Main(string[] args) {
    try {
      var result = Run(long.Parse(args[0]), bool.Parse(args[1]));
      using (var output = new System.IO.StreamWriter(Console.OpenStandardOutput())) output.WriteLine(result);
      return 0;
    } catch { return 1; }
  }

  static T Wait<T>(IAsyncOperation<T> operation) {
    using (var completed = new System.Threading.ManualResetEventSlim()) {
      operation.Completed = (sender, status) => completed.Set();
      completed.Wait();
      return operation.GetResults();
    }
  }
  public static string Run(long window, bool verify) {
    var available = Wait(UserConsentVerifier.CheckAvailabilityAsync());
    if (!verify || available != UserConsentVerifierAvailability.Available) return available.ToString();
    var factory = (IConsentWindow)WindowsRuntimeMarshal.GetActivationFactory(typeof(UserConsentVerifier));
    var iid = typeof(IAsyncOperation<UserConsentVerificationResult>).GUID;
    AllowSetForegroundWindow(-1);
    var operation = (IAsyncOperation<UserConsentVerificationResult>)factory.RequestVerificationForWindowAsync(new IntPtr(window), "${prompt}", ref iid);
    return Wait(operation).ToString();
  }
}`
const helloScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$framework = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
$references = @((Join-Path $framework 'System.Runtime.WindowsRuntime.dll'), [Reflection.Assembly]::Load('System.Runtime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a').Location, [Reflection.Assembly]::Load('System.Threading.Tasks, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a').Location, (Join-Path $env:SystemRoot 'System32/WinMetadata/Windows.Foundation.winmd'), (Join-Path $env:SystemRoot 'System32/WinMetadata/Windows.Security.winmd'))
$parameters = New-Object System.CodeDom.Compiler.CompilerParameters
$parameters.GenerateInMemory = $true
foreach ($reference in $references) { [void]$parameters.ReferencedAssemblies.Add($reference) }
$compiler = New-Object Microsoft.CSharp.CSharpCodeProvider
$source = @'
${consentSource}
'@
$compiled = $compiler.CompileAssemblyFromSource($parameters, $source)
if ($compiled.Errors.HasErrors) { throw ($compiled.Errors -join [Environment]::NewLine) }
$consent = $compiled.CompiledAssembly.GetType('BrowserConsent')
`

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

async function cachedConsentHelper(compiler: string, windows: string) {
  const directory = path.join(resolveAppStorageBaseDir(), 'security', 'os-auth')
  secureDirectory(directory)
  const name = 'hbs-os-consent-' + sha256(consentSource)
  const cache = localPath(path.join(directory, name))
  const executable = localPath(path.join(cache, name + '.exe'))
  if (!fs.existsSync(cache)) {
    // Publish the binary and its compilation digest together, including across app instances.
    const stage = fs.mkdtempSync(path.join(directory, 'compile-'))
    try {
      const source = path.join(stage, 'consent.cs')
      const binary = path.join(stage, name + '.exe')
      fs.writeFileSync(source, '\uFEFF' + consentSource, { flag: 'wx' })
      const references = ['System.Runtime.WindowsRuntime.dll', 'System.Runtime.dll', 'System.Threading.Tasks.dll']
        .map(file => path.join(path.dirname(compiler), file))
      references.push(...['Windows.Foundation.winmd', 'Windows.Security.winmd'].map(file => path.join(windows, 'System32', 'WinMetadata', file)))
      await execute(compiler, ['/nologo', '/target:winexe', '/out:' + binary, ...references.map(file => '/reference:' + file), source], { windowsHide: true, cwd: stage })
      fs.unlinkSync(source)
      fs.writeFileSync(path.join(stage, 'sha256'), sha256(fs.readFileSync(binary)), { flag: 'wx' })
      try { fs.renameSync(stage, cache) } catch (error) { if (!fs.existsSync(cache)) throw error }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true })
    }
  }
  const digest = fs.readFileSync(localPath(path.join(cache, 'sha256')), 'utf8')
  if (sha256(fs.readFileSync(localPath(executable))) !== digest) throw new Error('browser_os_auth_failed')
  return executable
}

async function windowsConsent(owner: BrowserWindow, verify: boolean): Promise<string> {
  const windows = process.env.SystemRoot!
  const compiler = ['Framework64', 'Framework'].map(arch => path.join(windows, 'Microsoft.NET', arch, 'v4.0.30319', 'csc.exe')).find(file => fs.existsSync(file))
  const helper = compiler && await cachedConsentHelper(compiler, windows)
  if (owner.isDestroyed()) throw new Error('browser_os_auth_failed')
  const handle = owner.getNativeWindowHandle()
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())
  if (verify) {
    if (owner.isMinimized()) owner.restore()
    owner.focus()
  }
  try {
    if (helper) {
      const { stdout } = await execute(helper, [hwnd.toString(), String(verify)], { windowsHide: false })
      return stdout.trim()
    }
    const script = helloScript + `$consent::Run(${hwnd}, $${verify ? 'true' : 'false'})`
    const executable = path.join(windows, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const { stdout } = await execute(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: !verify })
    return stdout.trim()
  } finally {
    if (verify && !owner.isDestroyed()) {
      try {
        owner.focus()
      } catch {
        // Ignore teardown race if window closed while OS consent dialog was open.
      }
    }
  }
}


async function touchIdConsent(_owner: BrowserWindow, verify: boolean) {
  if (!systemPreferences.canPromptTouchID()) return 'DeviceNotPresent'
  if (verify) await systemPreferences.promptTouchID(prompt)
  return verify ? 'Verified' : 'Available'
}

export const nativeConsent = {
  'windows-hello': windowsConsent,
  'touch-id': touchIdConsent,
  none: async () => 'DeviceNotPresent',
}[browserPlatform.consent]
