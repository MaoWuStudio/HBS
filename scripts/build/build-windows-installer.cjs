// SPDX-License-Identifier: MPL-2.0
const { execFileSync } = require('node:child_process')
const { mkdirSync } = require('node:fs')
const path = require('node:path')

// Use the Windows inbox compiler. The shell is embedded by NSIS, never installed
// into the application directory and never dependent on the target's Electron.
function compileInstaller(output, testEntry) {
  const root = path.resolve(__dirname, '../..')
  const framework = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319')
  mkdirSync(path.dirname(output), { recursive: true })
  execFileSync(path.join(framework, 'csc.exe'), [
    '/nologo', '/utf8output', '/codepage:65001', '/optimize+', '/warnaserror+', '/platform:anycpu',
    '/target:' + (testEntry ? 'exe' : 'winexe'), '/out:' + path.resolve(output),
    '/win32icon:public/icon.ico', '/reference:System.Xaml.dll', '/reference:System.Windows.Forms.dll',
    ...['WindowsBase', 'PresentationCore', 'PresentationFramework'].map(lib =>
      '/reference:' + path.join(framework, 'WPF', lib + '.dll')),
    '/resource:src/assets/brand/hongbaoshu-mark.png,Mark.png',
    '/resource:docs/privacy.md,Privacy.md',
    '/resource:installer/windows/Setup.xaml,Setup.xaml',
    path.join(root, 'installer/windows/Setup.cs'), path.join(root, 'installer/windows/InstallEngine.cs'),
    ...(testEntry ? ['/main:SetupTests', testEntry] : []),
  ], { cwd: root, windowsHide: true, stdio: 'inherit' })
}

// The same signed program is installed as the permanent shortcut target and
// as a version-local update worker. Only the latter accepts maintenance verbs.
function compileLauncher(output) {
  const root = path.resolve(__dirname, '../..')
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  mkdirSync(path.dirname(output), { recursive: true })
  execFileSync(compiler, [
    '/nologo', '/utf8output', '/codepage:65001', '/optimize+', '/warnaserror+', '/platform:anycpu',
    '/target:winexe', '/out:' + path.resolve(output), '/win32icon:public/icon.ico',
    '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll',
    path.join(root, 'installer/windows/VersionLauncher.cs'),
  ], { cwd: root, windowsHide: true, stdio: 'inherit' })
}

module.exports = { compileInstaller, compileLauncher }
