// SPDX-License-Identifier: MPL-2.0
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import windowsReleaseConfig from './windows-release.mjs'

// Electron native modules are installed and probed on the target host. Keep
// Windows signing credentials and distribution feeds confined to Windows.
export default function desktopReleaseConfig() {
  const platform = os.platform()
  if (platform === 'win32') return windowsReleaseConfig()
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new Error(`Unsupported desktop build host: ${platform}`)
  }
  const { build } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  build.directories.output = platform === 'linux' ? 'release/linux' : 'release/mac'
  const documents = 'document-components/' + platform + '-' + process.arch
  build.extraResources = build.extraResources.filter(resource => resource.from !== 'build/document-components')
  build.extraResources.push({ from: 'build/' + documents, to: documents })
  if (platform === 'linux') {
    // The isolated Sharp worker runs in plain Node and cannot read app.asar.
    build.asarUnpack.push('**/node_modules/semver/**/*')
    // The static runtime copies appOutDir over its template. Supply our own
    // launcher so a failed user-namespace probe never disables Chromium sandboxing.
    build.toolsets = { appimage: '1.0.3' }
    build.afterPack = ({ appOutDir }) => {
      // Fontconfig initializes before Electron Main. Both the Debian command
      // (also used by its .desktop entry) and AppImage must start here.
      const command = path.join(appOutDir, build.linux.executableName)
      renameSync(command, command + '-bin')
      for (const launcher of [command, path.join(appOutDir, 'AppRun')]) {
        copyFileSync(new URL('./linux-app-run.sh', import.meta.url), launcher)
        chmodSync(launcher, 0o755)
      }
    }
  } else {
    // npm archives may lack executable bits on node-pty's macOS helper.
    build.afterPack = ({ appOutDir, packager }) => {
      const moduleDir = path.join(packager.getResourcesDir(appOutDir), 'app.asar.unpacked', 'node_modules', 'node-pty')
      const location = ['build/Release', 'build/Debug', 'prebuilds/darwin-' + process.arch]
        .find(dir => existsSync(path.join(moduleDir, dir, 'pty.node')))
      if (!location) throw new Error('Missing macOS PTY binding')
      chmodSync(path.join(moduleDir, location, 'spawn-helper'), 0o755)
    }
  }
  return build
}
