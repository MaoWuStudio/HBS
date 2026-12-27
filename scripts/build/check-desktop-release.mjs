// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import desktopReleaseConfig from './desktop-release.mjs'
import { verifyPackagedSqlite } from './ensure-electron-native.cjs'

const { extractFile, getRawHeader, listPackage } = createRequire(import.meta.url)('@electron/asar')
const linux = process.platform === 'linux'
if (!linux && process.platform !== 'darwin') throw new Error('Use check:windows-release on Windows.')
const config = desktopReleaseConfig()
const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
const directory = path.resolve(config.directories.output)
const platform = linux ? 'linux' : 'mac'
const arch = process.arch
const appDir = platform + (arch === 'x64' ? '' : '-' + arch) + (linux ? '-unpacked' : '')
const resources = linux ? path.join(directory, appDir, 'resources')
  : path.join(directory, appDir, config.productName + '.app', 'Contents', 'Resources')
const archive = path.join(resources, 'app.asar')
const entries = listPackage(archive)
const header = getRawHeader(archive).header
assert.deepEqual(Object.keys(header.files).sort(), ['dist', 'dist-electron', 'node_modules', 'package.json'])
const app = JSON.parse(extractFile(archive, 'package.json').toString('utf8'))
assert.equal(app.version, version)
assert.equal(app.main, 'dist-electron/main.js')
for (const entry of [app.main, 'dist/index.html', 'dist-electron/linux-command-worker.js']) {
  assert.ok(extractFile(archive, entry).length, entry)
}
const target = process.platform + '-' + arch
const nodeModules = path.join(resources, 'app.asar.unpacked', 'node_modules')
assert.ok(entries.some(name => name.endsWith('/better-sqlite3/prebuilds/' + target + '.node')
  || name.endsWith('/better-sqlite3/build/Release/better_sqlite3.node')))
verifyPackagedSqlite(resources)
const secretary = JSON.parse(await readFile(path.join(resources, 'plugins/secretary/plugin.json'), 'utf8'))
assert.equal(secretary.name, 'hbs.secretary')
assert.ok(entries.some(name => name.endsWith('/node-pty/build/Release/pty.node')
  || name.endsWith('/node-pty/prebuilds/' + target + '/pty.node')))
await access(path.join(resources, 'document-components', target, 'bin', 'python3'), constants.X_OK)
const checksums = []
const verify = async (artifact, extension) => {
  const file = path.join(directory, artifact)
  assert.ok((await stat(file)).size > 0)
  if (extension === 'AppImage') {
    const temp = await mkdtemp(path.join(directory, 'appimage-check-'))
    try {
      execFileSync(file, ['--appimage-extract', 'AppRun'], { cwd: temp })
      assert.deepEqual(await readFile(path.join(temp, 'squashfs-root/AppRun')), await readFile(new URL('./linux-app-run.sh', import.meta.url)))
    } finally {
      if (path.dirname(temp) === directory) await rm(temp, { recursive: true, force: true })
    }
  } else if (extension === 'deb') {
    assert.equal(execFileSync('dpkg-deb', ['-f', file, 'Package'], { encoding: 'utf8' }).trim(), app.name)
    assert.equal(execFileSync('dpkg-deb', ['-f', file, 'Architecture'], { encoding: 'utf8' }).trim(), arch === 'x64' ? 'amd64' : arch)
  }
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  checksums.push(hash.digest('hex') + '  ' + artifact)
}

if (linux) {
  const command = path.join(directory, appDir, config.linux.executableName)
  await access(command, constants.X_OK)
  await access(command + '-bin', constants.X_OK)
  assert.deepEqual(await readFile(command), await readFile(new URL('./linux-app-run.sh', import.meta.url)))
  await access(path.join(resources, 'document-components', target, 'fonts.conf'), constants.R_OK)
  await access(path.join(resources, 'document-components', target, 'fonts/NotoSansSC-Regular.ttf'), constants.R_OK)
  const profile = await readFile(path.join(resources, 'apparmor-profile'), 'utf8')
  assert.ok(profile.includes(`"/opt/${config.productName}/${config.linux.executableName}-bin"`))
  await access(path.join(resources, 'linux-command-sandbox', target, 'hbs-linux-guard'), constants.X_OK)
  const desktop = new URL('../../native/linux-desktop/', import.meta.url)
  for (const module of (await readdir(desktop)).filter(name => name.endsWith('.py'))) {
    assert.deepEqual(await readFile(path.join(resources, 'linux-desktop', module)), await readFile(new URL(module, desktop)))
  }
  const node = path.join(resources, 'bin/hbs-node')
  // Plain Node can silently borrow missing transitive dependencies from the
  // build checkout. Only accept modules loaded from the unpacked application.
  execFileSync(node, ['-e', `
    const path = require('node:path')
    const root = require('node:fs').realpathSync(process.argv[1])
    const sharp = require(path.join(root, 'sharp'))
    sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer().then(() => {
      for (const file of Object.keys(require.cache)) {
        if (!file.startsWith(root + path.sep)) throw new Error('Sharp loaded an external dependency: ' + file)
      }
    })
  `, nodeModules], { env: { PATH: '/usr/bin:/bin' } })
} else {
  const binding = entries.find(name => name.endsWith('/node-pty/build/Release/pty.node')
    || name.endsWith('/node-pty/prebuilds/' + target + '/pty.node'))
  await access(path.join(resources, 'app.asar.unpacked', path.dirname(binding), 'spawn-helper'), constants.X_OK)
}
for (const ext of linux ? ['AppImage', 'deb'] : ['dmg', 'zip']) {
  const fileArch = linux && arch === 'x64' ? (ext === 'deb' ? 'amd64' : 'x86_64') : arch
  const artifact = config[platform].artifactName.replace('${version}', version).replace('${arch}', fileArch).replace('${ext}', ext)
  await verify(artifact, ext)
}
await writeFile(path.join(directory, 'SHA256SUMS'), checksums.join('\n') + '\n')
console.log(checksums.join('\n'))
