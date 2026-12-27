// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { NtExecutable, NtExecutableResource, Resource } from 'resedit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'

const childProcessOverride = vi.hoisted(() => ({ execFileSync: null }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    execFileSync: (...args) => (childProcessOverride.execFileSync ?? actual.execFileSync)(...args),
  }
})

import desktopReleaseConfig from './desktop-release.mjs'
import { publishPluginDirectory } from './publish-plugin-directory.mjs'
import windowsReleaseConfig from './windows-release.mjs'

const require = createRequire(import.meta.url)
const { FileMatcher } = require('app-builder-lib/out/fileMatcher.js')
const { compileInstaller } = require('./build-windows-installer.cjs')
const {
  createBundledBergamotPaths,
  isPreparedBundledBergamotReady,
  prepareBundledBergamot,
} = require('./prepare-bundled-bergamot.cjs')
const root = path.resolve(import.meta.dirname, '../..')
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

describe('desktop release configuration', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('uses the same signed and internal Windows release configuration', () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32')
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', '')
    expect(desktopReleaseConfig()).toEqual(windowsReleaseConfig())
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/releases')
    expect(desktopReleaseConfig().win.forceCodeSigning).toBe(true)
  })

  it.each([['1.99.1', false], ['1.101.0', true], ['1.102.0', true]])('configures release paths for Cargo %s', (version, trim) => {
    const { buildCargoRelease } = require('./cargo-release.cjs')
    const plan = { cargoExecutable: 'trusted/cargo.exe', cargoArguments: ['build', '--locked', '--release'] }
    const env = { CARGO_HOME: 'trusted' }
    const spawn = vi.fn().mockReturnValueOnce({ status: 0, stdout: `cargo ${version} (build)` }).mockReturnValue({ status: 0 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    buildCargoRelease(plan, root, env, spawn)
    expect(spawn).toHaveBeenNthCalledWith(1, plan.cargoExecutable, ['--version'], expect.objectContaining({ cwd: root, env }))
    expect(spawn).toHaveBeenNthCalledWith(2, plan.cargoExecutable,
      ['build', '--locked', '--release', ...(trim ? ['--config', 'profile.release.trim-paths="object"'] : [])],
      expect.objectContaining({ cwd: root, env, shell: false, windowsHide: true }))
    expect(warn).toHaveBeenCalledTimes(trim ? 0 : 1)
  })

  it('keeps Windows differential compression stable and pairs the WER helper with the product EXE', async () => {
    const { Platform } = require('app-builder-lib')
    const { beforeCopyExtraFiles } = require('app-builder-lib/out/electron/ElectronFramework.js')
    const { compute7zCompressArgs } = require('app-builder-lib/out/targets/archive.js')
    const { configureDifferentialAwareArchiveOptions } = require('app-builder-lib/out/targets/differentialUpdateInfoBuilder.js')
    const config = windowsReleaseConfig()
    expect(config.nsis.differentialPackage).toBe('store-asar')
    vi.stubEnv('ELECTRON_BUILDER_COMPRESSION_LEVEL', undefined)
    expect(compute7zCompressArgs('7z', configureDifferentialAwareArchiveOptions({}))).toContain('-m0=LZMA2:d=1m:c=4m')
    const parent = path.join(root, '.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const appOutDir = fs.mkdtempSync(path.join(parent, 'wer-'))
    try {
      for (const suffix of ['.exe', '_wer.dll']) fs.writeFileSync(path.join(appOutDir, 'electron' + suffix), suffix)
      await beforeCopyExtraFiles({ appOutDir, packager: {
        platform: Platform.WINDOWS, appInfo: { productFilename: config.productName },
        config: { ...config, electronLanguages: [] }, platformSpecificBuildOptions: {},
      } }, require('electron/package.json').version)
      for (const suffix of ['.exe', '_wer.dll']) {
        expect(fs.readFileSync(path.join(appOutDir, config.productName + suffix), 'utf8')).toBe(suffix)
      }
    } finally {
      if (path.dirname(appOutDir) === parent) fs.rmSync(appOutDir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('exercises the shipping WPF layout, setup transitions, path policy and worker receipts', { timeout: 30_000 }, () => {
    const parent = path.join(root, '.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const cwd = fs.mkdtempSync(path.join(parent, 'setup-ui-'))
    try {
      const tests = path.join(cwd, 'SetupTests.exe')
      compileInstaller(tests, path.join(root, 'installer/windows/SetupTests.cs'))
      execFileSync(tests, [], { cwd, windowsHide: true })
      const shell = path.join(cwd, 'HbsSetup.exe')
      compileInstaller(shell)
      const check = (directory, target = directory) => execFileSync(shell, ['--check'], {
        cwd, windowsHide: true,
        env: { ...process.env, HBS_SETUP_DIRECTORY: directory, HBS_SETUP_TARGET: target,
          HBS_SETUP_TICKET: 'fixture', HBS_SETUP_PREVIOUS: '', HBS_SETUP_SIZE: '0', HBS_SETUP_BRAND: '鸿宝书' },
      })
      const dest = path.join(cwd, '含空格 HBS')
      expect(() => check(dest)).not.toThrow()
      expect(() => check(dest, dest + ' extra')).toThrow(expect.objectContaining({ status: 123 }))
      expect(() => check(path.parse(cwd).root)).toThrow(expect.objectContaining({ status: 123 }))
      expect(fs.readdirSync(dest)).toEqual([])
      fs.writeFileSync(path.join(dest, 'keep.txt'), 'unrelated')
      expect(() => check(dest)).toThrow(expect.objectContaining({ status: 183 }))
      expect(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8')).toBe('unrelated')
      const empty = path.join(cwd, 'empty')
      const junction = path.join(cwd, 'junction')
      fs.mkdirSync(empty)
      fs.symlinkSync(empty, junction, 'junction')
      expect(() => check(junction)).toThrow(expect.objectContaining({ status: 183 }))
      expect(fs.readdirSync(empty)).toEqual([])
    } finally {
      if (path.dirname(cwd) === parent) fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it.each(['linux', 'darwin'])('builds an internal native %s package with no Windows feed or executable', (platform) => {
    vi.spyOn(os, 'platform').mockReturnValue(platform)
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/releases')
    const config = desktopReleaseConfig()
    const target = platform === 'linux' ? config.linux : config.mac
    expect(target.target).toEqual(platform === 'linux' ? ['AppImage', 'deb'] : ['dmg', 'zip'])
    if (platform === 'linux') {
      expect(config.asarUnpack).toContain('**/node_modules/semver/**/*')
      expect(config.deb.desktop?.entry?.Exec).toBeUndefined()
      expect(target.extraResources).toContainEqual({ from: 'native/linux-desktop', to: 'linux-desktop', filter: ['*.py'] })
      expect(config.deb.recommends).toEqual(expect.arrayContaining(['gir1.2-atspi-2.0', 'python3-xlib', 'gstreamer1.0-pipewire', 'xdg-desktop-portal']))
      expect(fs.readFileSync(path.join(root, config.deb.appArmorProfile), 'utf8')).toContain('/${executable}-bin"')
    }
    expect(config.publish).toBeNull()
    expect(config.extraResources.map((value) => value.from).join(' ')).not.toMatch(/win32-/u)
    // A second files selector with only exclusions causes the builder to
    // insert **/* and pick up source, diagnostics and even an active build log.
    expect(target.files).toBeUndefined()
    const expand = (pattern) => pattern.replaceAll('${platform}', platform).replaceAll('${arch}', 'x64')
    const app = new FileMatcher(root, root, expand, config.files).createFilter()
    const modules = new FileMatcher(root, root, expand, ['**/*', ...config.files.filter((pattern) => pattern.startsWith('!'))]).createFilter()
    const file = { isDirectory: () => false }
    expect(app(path.join(root, 'dist-electron/main.js'), file)).toBe(true)
    expect(app(path.join(root, 'dist/index.html'), file)).toBe(true)
    for (const relative of ['.env.local', '.tmp/test-artifacts/build.log', 'electron/main.ts', 'src/main.tsx']) {
      expect(app(path.join(root, relative), file)).toBe(false)
    }
    for (const binding of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']) {
      const keep = binding === platform + '-x64'
      expect(modules(path.join(root, 'node_modules/better-sqlite3/prebuilds', binding + '.node'), file)).toBe(keep)
      expect(modules(path.join(root, 'node_modules/node-pty/prebuilds', binding, 'pty.node'), file)).toBe(keep)
    }
    expect(modules(path.join(root, 'node_modules/node-pty/build/Release/pty.node'), file)).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('stages executable Linux and Mac launchers without disabling Chromium sandboxing', () => {
    const parent = path.join(root, '.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const appOutDir = fs.mkdtempSync(path.join(parent, 'desktop-release-'))
    const host = vi.spyOn(os, 'platform')
    try {
      host.mockReturnValue('linux')
      fs.writeFileSync(path.join(appOutDir, 'hongbaoshu'), 'electron', { mode: 0o755 })
      desktopReleaseConfig().afterPack({ appOutDir })
      expect(fs.readFileSync(path.join(appOutDir, 'hongbaoshu-bin'), 'utf8')).toBe('electron')
      const launcher = path.join(appOutDir, 'AppRun')
      expect(fs.statSync(launcher).mode & 0o111).toBe(0o111)
      expect(fs.readFileSync(launcher, 'utf8')).not.toContain('--no-sandbox')
      host.mockReturnValue('darwin')
      const pt = path.join(appOutDir, 'app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-' + process.arch)
      fs.mkdirSync(pt, { recursive: true })
      fs.writeFileSync(path.join(pt, 'pty.node'), '')
      fs.writeFileSync(path.join(pt, 'spawn-helper'), '', { mode: 0o644 })
      desktopReleaseConfig().afterPack({ appOutDir, packager: { getResourcesDir: () => appOutDir } })
      expect(fs.statSync(path.join(pt, 'spawn-helper')).mode & 0o111).toBe(0o111)
    } finally {
      if (path.dirname(appOutDir) === parent) fs.rmSync(appOutDir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'linux')('loads bundled fonts before Electron starts and preserves explicit desktop settings and URLs', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const appOutDir = fs.mkdtempSync(path.join(parent, 'desktop 字体-'))
    try {
      const config = path.join(appOutDir, 'resources/document-components/linux-' + process.arch, 'fonts.conf')
      fs.mkdirSync(path.dirname(config), { recursive: true })
      fs.writeFileSync(config, '<fontconfig/>')
      const command = path.join(appOutDir, 'hongbaoshu')
      fs.writeFileSync(
        command,
        '#!/bin/sh\nprintf "%s\\n" "$FONTCONFIG_FILE" "$LD_LIBRARY_PATH" "$XDG_DATA_DIRS" "$@"\n',
        { mode: 0o755 },
      )
      desktopReleaseConfig().afterPack({ appOutDir })
      const link = path.join(appOutDir, 'bin/hongbaoshu')
      fs.mkdirSync(path.dirname(link))
      fs.symlinkSync(command, link)
      const urls = ['hongbaoshu://open?name=测试&item=1', 'file:///space here']
      const launch = (file, env, args = urls) => execFileSync(file, args, {
        env: { PATH: '/usr/bin:/bin', XDG_DATA_DIRS: '/data', LD_LIBRARY_PATH: '/lib', ...env },
        encoding: 'utf8',
      }).trimEnd().split('\n')
      // Use a short bind path even in a deeply nested CI checkout.
      const socket = path.join(appOutDir, 'wayland-0')
      const server = createServer()
      await new Promise((resolve, reject) => server.once('error', reject).listen(path.relative(process.cwd(), socket), resolve))
      try {
        const wsl = { WSL_DISTRO_NAME: 'Ubuntu', XDG_RUNTIME_DIR: appOutDir, WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }
        const defaults = [config, '/lib', '/data']
        expect(launch(link, wsl)).toEqual([...defaults, '--ozone-platform=wayland', ...urls])
        expect(launch(command, { ...wsl, WAYLAND_DISPLAY: socket })).toEqual([...defaults, '--ozone-platform=wayland', ...urls])
        expect(launch(command, wsl, ['--ozone-platform=x11', ...urls])).toEqual([...defaults, '--ozone-platform=x11', ...urls])
        for (const overrides of [{ DISPLAY: ':99' }, { XDG_SESSION_TYPE: 'x11' }, { WSL_DISTRO_NAME: '' }, { WAYLAND_DISPLAY: 'absent' }]) {
          expect(launch(command, { ...wsl, ...overrides })).toEqual([...defaults, ...urls])
        }
      } finally {
        server.close()
      }
      for (const file of [link, command, path.join(appOutDir, 'AppRun')]) {
        expect(launch(file, {})).toEqual([config, '/lib', '/data', ...urls])
        expect(launch(file, { FONTCONFIG_FILE: '/custom/fonts.conf' })).toEqual(['/custom/fonts.conf', '/lib', '/data', ...urls])
      }
    } finally {
      if (path.dirname(appOutDir) === parent) fs.rmSync(appOutDir, { recursive: true, force: true })
    }
  })
})

describe('Windows distribution configuration', () => {
  beforeEach(() => {
    childProcessOverride.execFileSync = vi.fn()
    vi.stubEnv('HBS_RELEASE_MODE', '')
    vi.stubEnv('HBS_UPDATE_PUBLIC_KEY', '')
    vi.stubEnv('HBS_UPDATE_PRIVATE_KEY', '')
  })

  afterEach(() => {
    childProcessOverride.execFileSync = null
    vi.unstubAllEnvs()
  })

  it('does not turn credentials or a developer feed into an update source', () => {
    vi.stubEnv('GH_TOKEN', 'test-token')
    vi.stubEnv('HBS_UPDATE_GITHUB_REPO', 'example/source')
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', '')
    const config = windowsReleaseConfig()
    expect(config.publish).toBeNull()
    const office = JSON.parse(fs.readFileSync(path.join(root, 'plugins/office/runtime/collabora-lock.json'), 'utf8'))
    const components = [...config.extraResources, ...config.win.extraResources]
      .filter(resource => resource.to === 'document-components')
    expect(components).toEqual([{
      from: 'build/document-components', to: 'document-components', filter: [office.architectures.x64.filename],
    }])
    expect(config.directories.output).toBe('release/internal')
    expect(config.win.verifyUpdateCodeSignature).toBe(true)
  })

  it('requires signing and embeds only the separate distribution coordinates', () => {
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/desktop-releases')
    vi.stubEnv('HBS_RELEASE_TOKEN', 'test-token')
    const config = windowsReleaseConfig()
    expect(config.win).toMatchObject({ forceCodeSigning: true, verifyUpdateCodeSignature: true })
    expect(config.directories.output).toBe('release/signed')
    expect(config.publish).toEqual([{ provider: 'github', owner: 'example', repo: 'desktop-releases', releaseType: 'release' }])
    expect(JSON.stringify(config)).not.toContain('test-token')
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', '')
    expect(windowsReleaseConfig().publish).toBeNull()
  })

  it.each(['public', 'dual'])('writes only the public key into %s packages and keeps the source explicit', mode => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    vi.stubEnv('HBS_RELEASE_MODE', mode)
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/source')
    vi.stubEnv('GITHUB_REPOSITORY', 'example/source')
    vi.stubEnv('HBS_UPDATE_PRIVATE_KEY', privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const config = windowsReleaseConfig()
    expect(config.directories.output).toBe('release/' + mode)
    expect(config.win.signExecutable).toBe(mode === 'dual')
    expect(config.win.verifyUpdateCodeSignature).toBe(mode === 'dual')
    expect(Boolean(config.win.forceCodeSigning)).toBe(mode === 'dual')
    expect(Boolean(config.afterSign)).toBe(mode === 'dual')
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const appOutDir = fs.mkdtempSync(path.join(parent, 'windows-feed-'))
    try {
      const file = path.join(appOutDir, 'resources', 'app-update.yml')
      const feed = { provider: 'github', owner: 'example', repo: 'source', updaterCacheDirName: 'test-updater',
        ...(mode === 'dual' ? { publisherName: ['Test'] } : {}) }
      fs.mkdirSync(path.dirname(file))
      fs.writeFileSync(file, stringify({ ...feed, channel: 'beta' }))
      const source = path.join(appOutDir, 'source.exe')
      const bytes = Buffer.from(NtExecutable.createEmpty().generate())
      fs.writeFileSync(source, bytes)
      const staged = ['runtime-command-broker', 'computer-use-sidecar', 'bergamot-sidecar'].map(folder => {
        const name = folder === 'computer-use-sidecar' ? 'hbs-cu-sidecar' : 'hbs-' + folder
        const directory = path.join(appOutDir, 'resources', folder, 'win32-x64')
        fs.mkdirSync(directory, { recursive: true })
        const exe = path.join(directory, name + '.exe')
        const record = path.join(directory, name + '.manifest.json')
        fs.linkSync(source, exe)
        fs.writeFileSync(record, JSON.stringify({ executable: name + '.exe', sha256: sha256(bytes) }))
        return { exe, record }
      })
      config.afterPack({ appOutDir })
      expect(fs.readFileSync(source).equals(bytes)).toBe(true)
      for (const { exe, record } of staged) {
        const data = fs.readFileSync(exe)
        const resources = NtExecutableResource.from(NtExecutable.from(data))
        const [version] = Resource.VersionInfo.fromEntries(resources.entries)
        expect(version.getStringValues({ lang: 1033, codepage: 1200 })).toMatchObject({
          ProductName: config.productName, ProductVersion: JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version,
          OriginalFilename: path.basename(exe),
        })
        expect(JSON.parse(fs.readFileSync(record)).sha256).toBe(sha256(data))
      }
      expect(parse(fs.readFileSync(file, 'utf8'))).toEqual({
        ...feed, hbsUpdatePublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      })
      expect(JSON.stringify(config)).not.toContain('PRIVATE KEY')
    } finally {
      if (path.dirname(appOutDir) === parent) fs.rmSync(appOutDir, { recursive: true, force: true })
    }
  })

  it('never silently changes release mode when a key, target or certificate is missing', () => {
    vi.stubEnv('CI', 'true')
    vi.stubEnv('HBS_RELEASE_MODE', 'public')
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', '')
    expect(() => windowsReleaseConfig()).toThrow('HBS_RELEASE_GITHUB_REPO')
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/releases')
    expect(() => windowsReleaseConfig()).toThrow('HBS_UPDATE_PRIVATE_KEY')
    vi.stubEnv('HBS_UPDATE_PUBLIC_KEY', 'bad key')
    expect(() => windowsReleaseConfig()).toThrow()
    vi.stubEnv('HBS_RELEASE_MODE', 'typo')
    expect(() => windowsReleaseConfig()).toThrow('HBS_RELEASE_MODE')
  })

  it('updates packaged native hashes only after checking the signatures and preserves pinned vendor bytes', () => {
    vi.stubEnv('HBS_RELEASE_GITHUB_REPO', 'example/desktop-releases')
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const appOutDir = fs.mkdtempSync(path.join(parent, 'windows-sign-'))
    const stage = (folder, name, metadata) => {
      const directory = path.join(appOutDir, 'resources', folder, 'win32-x64')
      fs.mkdirSync(directory, { recursive: true })
      const filename = path.join(directory, name + '.manifest.json')
      fs.writeFileSync(filename, JSON.stringify(metadata))
      fs.writeFileSync(path.join(directory, name + '.exe'), 'signed')
      return filename
    }
    try {
      const broker = stage('runtime-command-broker', 'hbs-runtime-command-broker', {
        artifacts: [
          { fileName: 'hbs-runtime-command-broker.exe', sha256: sha256('unsigned') },
          { fileName: 'OpenConsole.exe', sha256: sha256('vendor') },
        ],
      })
      const vendor = path.join(path.dirname(broker), 'OpenConsole.exe')
      fs.writeFileSync(vendor, 'vendor')
      const desktop = stage('computer-use-sidecar', 'hbs-cu-sidecar', { fileName: 'hbs-cu-sidecar.exe' })
      const translation = stage('bergamot-sidecar', 'hbs-bergamot-sidecar', { executable: 'hbs-bergamot-sidecar.exe' })
      const { afterSign } = windowsReleaseConfig()
      childProcessOverride.execFileSync.mockImplementationOnce(() => { throw new Error('Invalid signature') })
      expect(() => afterSign({ appOutDir })).toThrow('Invalid signature')
      expect(JSON.parse(fs.readFileSync(broker, 'utf8')).artifacts[0].sha256).toBe(sha256('unsigned'))
      afterSign({ appOutDir })
      expect(JSON.parse(childProcessOverride.execFileSync.mock.lastCall[2].env.HBS_CHECK_FILES))
        .toContain(path.join(root, 'build/installer/HbsSetup.exe'))
      for (const file of [desktop, translation]) expect(JSON.parse(fs.readFileSync(file, 'utf8')).sha256).toBe(sha256('signed'))
      expect(JSON.parse(fs.readFileSync(broker, 'utf8')).artifacts.map((entry) => entry.sha256))
        .toEqual([sha256('signed'), sha256('vendor')])
      fs.writeFileSync(vendor, 'unexpected')
      expect(() => afterSign({ appOutDir })).toThrow('OpenConsole.exe')
    } finally {
      if (path.dirname(appOutDir) === parent) fs.rmSync(appOutDir, { recursive: true, force: true })
    }
  })

  it.each(['example/source', 'maowustudio/hbs', 'example/..', 'https://example.com/', 'user:token@org/repo'])(
    'rejects a source repository or unsafe distribution target (%s)',
    (target) => {
      vi.stubEnv('GITHUB_REPOSITORY', 'Example/Source')
      vi.stubEnv('HBS_RELEASE_GITHUB_REPO', target)
      expect(() => windowsReleaseConfig()).toThrow('HBS_RELEASE_GITHUB_REPO')
    },
  )
})

describe('Desktop release handoff', () => {
  it.runIf(process.platform === 'win32')('checks Windows and Linux downloads against their own manifests before publication', () => {
    const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8'))
    const steps = workflow.jobs['publish-desktop'].steps
    const verify = steps.find(step => step.name === 'Verify downloaded release files')
    const parent = path.join(root, '.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const cwd = fs.mkdtempSync(path.join(parent, 'desktop-assets-'))
    try {
      const installer = 'HongBaoShu-Setup-1.0.0.exe'
      const prepare = (platform, names) => {
        const dir = path.join(cwd, 'artifacts', platform)
        fs.mkdirSync(dir, { recursive: true })
        for (const name of names) fs.writeFileSync(path.join(dir, name), name)
        return { dir, names, manifest: JSON.stringify(Object.fromEntries(names.map(name => [name, sha256(name)]))) }
      }
      const windows = prepare('windows', [installer, installer + '.blockmap', installer + '.sha256', 'latest.yml'])
      const linux = prepare('linux', ['HongBaoShu-1.0.0-linux-x86_64.AppImage', 'HongBaoShu-1.0.0-linux-amd64.deb', 'SHA256SUMS'])
      expect(verify.env).toEqual({
        WINDOWS_ASSETS: '${{ needs.release-windows.outputs.assets }}',
        LINUX_ASSETS: '${{ needs.release-linux.outputs.assets }}',
      })
      const check = () => execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference = 'Stop'\n" + verify.run], {
        cwd, windowsHide: true, stdio: 'pipe',
        env: { ...process.env, WINDOWS_ASSETS: windows.manifest, LINUX_ASSETS: linux.manifest },
      })
      expect(check).not.toThrow()
      for (const { dir, names } of [windows, linux]) {
        const file = path.join(dir, names[0])
        const extra = path.join(dir, 'unexpected.bin')
        fs.renameSync(file, extra)
        expect(check).toThrow(/Unexpected release file/)
        fs.unlinkSync(extra)
        expect(check).toThrow(new RegExp('exactly ' + names.length))
        fs.writeFileSync(file, 'changed')
        expect(check).toThrow(/checksum mismatch/)
        fs.writeFileSync(file, names[0])
      }
    } finally {
      if (path.dirname(cwd) === parent) fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('prepare-bundled-bergamot', () => {
  const tempDirs = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function createFakeFixture() {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-bergamot-bundle-'))
    tempDirs.push(fixtureRoot)

    const jsBytes = Buffer.from('function loadBergamot() {}\n', 'utf8')
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const enzhModelBytes = Buffer.from('fake-enzh-model-weights', 'utf8')
    const enzhVocabBytes = Buffer.from('fake-enzh-vocab', 'utf8')
    const zhenModelBytes = Buffer.from('fake-zhen-model-weights', 'utf8')
    const zhenVocabBytes = Buffer.from('fake-zhen-vocab', 'utf8')

    const localLoaderDir = path.join(fixtureRoot, 'third_party', 'bergamot')
    fs.mkdirSync(localLoaderDir, { recursive: true })
    fs.writeFileSync(path.join(localLoaderDir, 'bergamot-translator.js'), jsBytes)

    const spec = {
      schemaVersion: 1,
      cdnBaseUrl: 'https://cdn.example.invalid/translations/',
      runtime: {
        release: 'v0.6.0',
        version: '3.0',
        jsLoader: {
          fileName: 'bergamot-translator.js',
          localPath: 'third_party/bergamot/bergamot-translator.js',
          size: jsBytes.length,
          sha256: sha256(jsBytes),
        },
        wasm: {
          fileName: 'bergamot-translator.wasm',
          location: 'wasm/bergamot-translator.wasm',
          size: wasmBytes.length,
          sha256: sha256(wasmBytes),
        },
      },
      bundledModelIds: ['en_zh-Hans', 'zh-Hans_en'],
      models: {
        'en_zh-Hans': {
          id: 'en_zh-Hans',
          version: '2.2',
          files: [
            {
              fileType: 'model',
              fileName: 'model.enzh.intgemm.alphas.bin',
              location: 'models/enzh.bin',
              size: enzhModelBytes.length,
              sha256: sha256(enzhModelBytes),
            },
            {
              fileType: 'vocab',
              fileName: 'vocab.enzh.spm',
              location: 'models/enzh.spm',
              size: enzhVocabBytes.length,
              sha256: sha256(enzhVocabBytes),
            },
          ],
        },
        'zh-Hans_en': {
          id: 'zh-Hans_en',
          version: '2.0',
          files: [
            {
              fileType: 'model',
              fileName: 'model.zhen.intgemm.alphas.bin',
              location: 'models/zhen.bin',
              size: zhenModelBytes.length,
              sha256: sha256(zhenModelBytes),
            },
            {
              fileType: 'vocab',
              fileName: 'vocab.zhen.spm',
              location: 'models/zhen.spm',
              size: zhenVocabBytes.length,
              sha256: sha256(zhenVocabBytes),
            },
          ],
        },
      },
    }

    const remotePayloads = new Map([
      ['https://cdn.example.invalid/translations/wasm/bergamot-translator.wasm', wasmBytes],
      ['https://cdn.example.invalid/translations/models/enzh.bin', enzhModelBytes],
      ['https://cdn.example.invalid/translations/models/enzh.spm', enzhVocabBytes],
      ['https://cdn.example.invalid/translations/models/zhen.bin', zhenModelBytes],
      ['https://cdn.example.invalid/translations/models/zhen.spm', zhenVocabBytes],
    ])

    let fetchCount = 0
    const fetchImpl = async (url) => {
      fetchCount += 1
      const payload = remotePayloads.get(String(url))
      if (!payload) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      }
    }

    return { root: fixtureRoot, spec, remotePayloads, fetchImpl, getFetchCount: () => fetchCount }
  }

  it('stages verified Bergamot runtime and bundled en <-> zh-Hans models, then reuses ready state', async () => {
    const fixture = createFakeFixture()
    const first = await prepareBundledBergamot({
      root: fixture.root,
      spec: fixture.spec,
      fetchImpl: fixture.fetchImpl,
      log: () => undefined,
    })

    expect(first.status).toBe('prepared')
    expect(fixture.getFetchCount()).toBe(5)

    const paths = createBundledBergamotPaths(fixture.root, fixture.spec)
    expect(isPreparedBundledBergamotReady(paths)).toBe(true)

    const second = await prepareBundledBergamot({
      root: fixture.root,
      spec: fixture.spec,
      fetchImpl: fixture.fetchImpl,
      log: () => undefined,
    })
    expect(second.status).toBe('reused')
    expect(fixture.getFetchCount()).toBe(5)
  })

  it('repairs corrupted staged files from verified vendor cache without extra network fetches', async () => {
    const fixture = createFakeFixture()
    await prepareBundledBergamot({
      root: fixture.root,
      spec: fixture.spec,
      fetchImpl: fixture.fetchImpl,
      log: () => undefined,
    })

    const paths = createBundledBergamotPaths(fixture.root, fixture.spec)
    const stagedModelPath = path.join(paths.destinationDirectory, 'models', 'en_zh-Hans', 'model.enzh.intgemm.alphas.bin')
    fs.writeFileSync(stagedModelPath, 'corrupted')
    expect(isPreparedBundledBergamotReady(paths)).toBe(false)

    const repaired = await prepareBundledBergamot({
      root: fixture.root,
      spec: fixture.spec,
      fetchImpl: fixture.fetchImpl,
      log: () => undefined,
    })
    expect(repaired.status).toBe('prepared')
    expect(fixture.getFetchCount()).toBe(5)
    expect(isPreparedBundledBergamotReady(paths)).toBe(true)
  })

  it('rejects tampered remote artifacts before staging', async () => {
    const fixture = createFakeFixture()
    fixture.remotePayloads.set(
      'https://cdn.example.invalid/translations/models/enzh.bin',
      Buffer.from('fake-enzh-model-tampered!!', 'utf8'),
    )

    await expect(prepareBundledBergamot({
      root: fixture.root,
      spec: fixture.spec,
      fetchImpl: fixture.fetchImpl,
      log: () => undefined,
    })).rejects.toThrow(/SHA-256 mismatch|size mismatch/i)
  })
})

describe('plugin directory publication', () => {
  let fixtureRoot
  let output
  const options = { checking: false, staleMessage: 'stale plugin' }

  async function stage(text) {
    const directory = await fsPromises.mkdtemp(path.join(fixtureRoot, 'stage-'))
    await fsPromises.mkdir(path.join(directory, 'ui'))
    await fsPromises.writeFile(path.join(directory, 'ui', 'page'), text)
    return directory
  }

  beforeEach(async () => {
    const base = path.resolve('.tmp/test-artifacts')
    await fsPromises.mkdir(base, { recursive: true })
    fixtureRoot = await fsPromises.mkdtemp(path.join(base, 'plugin-publication-'))
    output = path.join(fixtureRoot, 'plugins', 'computer-use')
    await fsPromises.mkdir(path.dirname(output))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fsPromises.rm(fixtureRoot, { recursive: true, force: true })
  })

  it('coalesces simultaneous first publications and leaves an identical installed package in place', async () => {
    const stages = await Promise.all(['v1', 'v1', 'v1'].map(stage))
    const rename = vi.spyOn(fsPromises, 'rename')
    await Promise.all(stages.map((dir, index) => publishPluginDirectory(dir, output, { ...options, checking: index === 1 })))
    expect(rename).toHaveBeenCalledTimes(1)
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('v1')
  })

  it('checks actual resources and repairs a changed package only in build mode', async () => {
    await publishPluginDirectory(await stage('v1'), output, options)
    await fsPromises.writeFile(path.join(output, 'ui', 'page'), 'changed')
    const next = await stage('v1')
    await expect(publishPluginDirectory(next, output, { ...options, checking: true })).rejects.toThrow('stale plugin')
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('changed')
    await fsPromises.writeFile(path.join(output, 'obsolete'), '')
    await publishPluginDirectory(next, output, options)
    expect(await fsPromises.readdir(output)).toEqual(['ui'])
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('v1')
  })

  it('restores the previous package when the staged directory cannot be published', async () => {
    await publishPluginDirectory(await stage('old'), output, options)
    const next = await stage('new')
    const rename = fsPromises.rename.bind(fsPromises)
    vi.spyOn(fsPromises, 'rename').mockImplementation((from, to) => {
      if (from === next) throw Object.assign(new Error('publish failed'), { code: 'EIO' })
      return rename(from, to)
    })
    await expect(publishPluginDirectory(next, output, options)).rejects.toThrow('publish failed')
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('old')
  })

  it('recovers an interrupted swap before processing a check', async () => {
    await publishPluginDirectory(await stage('old'), output, options)
    await fsPromises.rename(output, path.join(fixtureRoot, '.hbs-computer-use.previous'))
    await expect(publishPluginDirectory(await stage('new'), output, { ...options, checking: true })).rejects.toThrow('stale plugin')
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('old')
  })

  it.skipIf(process.platform !== 'win32')('retries transient Windows sharing errors on directory publication', async () => {
    const next = await stage('new')
    const rename = vi.spyOn(fsPromises, 'rename')
    rename.mockRejectedValueOnce(Object.assign(new Error('sharing violation'), { code: 'EPERM' }))
    await publishPluginDirectory(next, output, options)
    expect(rename).toHaveBeenCalledTimes(2)
    expect(await fsPromises.readFile(path.join(output, 'ui', 'page'), 'utf8')).toBe('new')
  })
})
