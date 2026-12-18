// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import type { HbsBrowserCompanionBrowserKind as BrowserKind, HbsBrowserCompanionState } from '@hongbaoshu/frontend-api/plugin'
import { extensionId, nativeHostName, record } from './companion-protocol'
import { localPath, secureDirectory } from './companion-paths'

export interface CompanionEnvironment {
  base: string
  bundle: string
  home: string
  platform: NodeJS.Platform
  executable: string
  developmentAppPath?: string
  secure?: (directory: string) => void
  browserLocations?: Partial<Record<BrowserKind, string[]>>
  registry?: (action: 'get' | 'set' | 'delete', key: string, manifest: string) => string | undefined
}
const execFileAsync = promisify(execFile)
function registry(action: 'get' | 'set' | 'delete', key: string, manifest: string) {
  const args = action === 'get' ? ['query', key, '/ve'] : action === 'set' ? ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'] : ['delete', key, '/f']
  try {
    const out = execFileSync(path.join(process.env.SystemRoot!, 'System32/reg.exe'), args, { encoding: 'utf8', windowsHide: true })
    return /REG_SZ\s+(.+)/u.exec(out)?.[1]?.trim()
  } catch (err) { if (action === 'get' && (err as {status?: number}).status === 1) return; throw err }
}
async function registryGetAsync(key: string) {
  try {
    const { stdout } = await execFileAsync(path.join(process.env.SystemRoot!, 'System32/reg.exe'), ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true })
    return /REG_SZ\s+(.+)/u.exec(stdout)?.[1]?.trim()
  } catch (err) {
    const code = (err as { code?: number | string; status?: number }).code ?? (err as { status?: number }).status
    if (code === 1) return
    throw err
  }
}
function atomic(file: string, bytes: string | Buffer, mode = 0o600) {
  localPath(file)
  const temp = file + '.' + randomUUID()
  try { fs.writeFileSync(temp, bytes, { flag: 'wx', mode }); fs.renameSync(temp, file) }
  finally { fs.rmSync(temp, { force: true }) }
}
function developmentNode(appPath: string, platform: NodeJS.Platform) {
  const name = platform === 'win32' ? 'node.exe' : 'node'
  const modules = path.resolve(appPath, 'node_modules')
  let physicalModules = modules
  try { physicalModules = fs.realpathSync.native(modules) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return }
  const contains = (root: string, file: string) => {
    const relative = path.relative(root, file)
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
  }
  const candidates = [process.env.npm_node_execpath, ...(process.env.PATH ?? '').split(path.delimiter)
    .filter(directory => path.isAbsolute(directory)).map(directory => path.join(directory, name))]
  for (const candidate of new Set(candidates)) {
    if (!candidate || !path.isAbsolute(candidate) || path.basename(candidate).toLowerCase() !== name) continue
    try {
      const executable = fs.realpathSync.native(candidate)
      if (contains(modules, candidate) || contains(physicalModules, executable)) continue
      if (path.basename(executable).toLowerCase() !== name) continue
      const version = execFileSync(executable, ['--version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (Number(/^v(\d+)\.\d+\.\d+/u.exec(version)?.[1]) >= 22) return executable
    } catch { /* Another PATH entry may provide a usable Node runtime. */ }
  }
}

export class CompanionRegistry {
  private launcherText?: string
  readonly root: string
  readonly extensionDir: string
  constructor(readonly env: CompanionEnvironment) {
    this.root = localPath(path.join(env.base, 'browser-companion'))
    this.extensionDir = localPath(path.join(env.base, 'companion-extension'))
  }
  private paths(browser: BrowserKind) {
    const vendor = browser === 'edge' ? 'Microsoft/Edge' : 'Google/Chrome'
    const base = this.env.platform === 'win32' ? path.join(this.root, browser)
      : this.env.platform === 'darwin' ? path.join(this.env.home, 'Library/Application Support', browser === 'edge' ? 'Microsoft Edge' : vendor, 'NativeMessagingHosts')
      : path.join(this.env.home, '.config', browser === 'edge' ? 'microsoft-edge' : 'google-chrome', 'NativeMessagingHosts')
    return { key: 'HKCU\\Software\\' + vendor.replace('/', '\\') + '\\NativeMessagingHosts\\' + nativeHostName, manifest: localPath(path.join(base, nativeHostName + '.json')) }
  }
  detected(browser: BrowserKind) {
    const { home, platform, browserLocations } = this.env
    const appName = browser === 'edge' ? 'Microsoft Edge.app' : 'Google Chrome.app'
    const exe = browser === 'edge' ? 'Microsoft/Edge/Application/msedge.exe' : 'Google/Chrome/Application/chrome.exe'
    const locations = browserLocations ? browserLocations[browser] ?? []
      : platform === 'darwin' ? [path.join(home, 'Applications', appName), path.join('/Applications', appName)]
      : platform === 'win32' ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter((base): base is string => !!base).map(base => path.join(base, exe))
      : browser === 'edge' ? ['/usr/bin/microsoft-edge', '/opt/microsoft/msedge/msedge'] : ['/usr/bin/google-chrome', '/opt/google/chrome/chrome']
    return locations.some(file => fs.existsSync(file))
  }
  private get launcher() { return path.join(this.root, this.env.platform === 'win32' ? 'launch.cmd' : 'launch.sh') }
  trusted(): string[] {
    const file = localPath(path.join(this.root, 'trusted.json'))
    if (!fs.existsSync(file)) return []
    const ids = record(JSON.parse(fs.readFileSync(file, 'utf8'))).extraExtensionIds
    if (!Array.isArray(ids) || !ids.every((v): v is string => typeof v === 'string' && /^[a-p]{32}$/.test(v))) throw new Error('companion_config_invalid')
    return ids
  }
  private verifyManifest(manifest: string, reg: string | undefined): HbsBrowserCompanionState['registrations']['chrome'] {
    if (!reg) return 'missing'
    if (reg !== manifest) return 'broken'
    try {
      const row = record(JSON.parse(fs.readFileSync(manifest, 'utf8')))
      const expected = this.origins()
      return row.name === nativeHostName && row.path === this.launcher && row.type === 'stdio' && JSON.stringify(row.allowed_origins) === JSON.stringify(expected)
        && fs.existsSync(localPath(this.launcher)) && fs.readFileSync(localPath(this.launcher), 'utf8') === this.expectedLauncher()
        && [path.join(this.root, 'companion-native-host.cjs'), path.join(this.root, 'trusted.json')].every(file => fs.statSync(localPath(file), { throwIfNoEntry: false })?.isFile()) ? 'registered' : 'broken'
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' && this.env.platform !== 'win32' ? 'missing' : 'broken' }
  }
  status(browser: BrowserKind): HbsBrowserCompanionState['registrations']['chrome'] {
    const { key, manifest } = this.paths(browser)
    const reg = this.env.platform === 'win32' ? (this.env.registry ?? registry)('get', key, manifest) : manifest
    return this.verifyManifest(manifest, reg)
  }
  async statusAsync(browser: BrowserKind): Promise<HbsBrowserCompanionState['registrations']['chrome']> {
    const { key, manifest } = this.paths(browser)
    const reg = this.env.platform === 'win32'
      ? (this.env.registry ? this.env.registry('get', key, manifest) : await registryGetAsync(key))
      : manifest
    return this.verifyManifest(manifest, reg)
  }
  private expectedLauncher() {
    if (this.launcherText) return this.launcherText
    const win = this.env.platform === 'win32'
    const node = this.env.developmentAppPath && developmentNode(this.env.developmentAppPath, this.env.platform)
    const exe = node || this.env.executable
    if (/[\r\n"]/u.test(exe)) throw new Error('companion_executable_invalid')
    return this.launcherText = win ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' + (node ? '' : 'set "ELECTRON_RUN_AS_NODE=1"\r\n') + '"' + exe.replaceAll('%','%%') + '" "%~dp0companion-native-host.cjs" "%~1" "%~2"\r\n'
      : "#!/bin/sh\n" + (node ? '' : 'export ELECTRON_RUN_AS_NODE=1\n') + "exec '" + exe.replaceAll("'", "'\\''") + "' '" + path.join(this.root, 'companion-native-host.cjs').replaceAll("'", "'\\''") + "' \"$1\"\n"
  }
  private origins() { return [...new Set([extensionId, ...this.trusted()])].map(id => 'chrome-extension://' + id + '/') }
  private hashes() { return record(record(JSON.parse(fs.readFileSync(path.join(this.env.bundle, '.hbs/integrity.json'), 'utf8'))).files) }
  private verified(name: string, hash: unknown) {
    const bytes = fs.readFileSync(localPath(path.join(this.env.bundle, name)))
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('companion_integrity_failed')
    return bytes
  }
  exportExtension() {
    const hashes = this.hashes()
    const files = Object.entries(hashes).filter(([name]) => name.startsWith('companion-extension/'))
    if (!files.some(([name]) => name === 'companion-extension/manifest.json')) throw new Error('companion_manifest_missing')
    const verified = files.map(([name, hash]) => {
      if (!/^companion-extension\/(?:[\w.-]+\/)*[\w.-]+$/u.test(name) || name.split('/').includes('..')) throw new Error('companion_path_invalid')
      return { bytes: this.verified(name, hash), dest: localPath(path.join(this.env.base, name)) }
    })
    for (const { bytes, dest } of verified) {
      if (fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes)) continue
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
      atomic(dest, bytes)
    }
  }
  install(browsers: BrowserKind[], extra: string[] = this.trusted()) {
    if (!extra.every(id => /^[a-p]{32}$/.test(id))) throw new Error('companion_origin_denied')
    this.exportExtension()
    const installed = (['chrome','edge'] as const).filter(browser => this.status(browser) !== 'missing')
    ;(this.env.secure ?? secureDirectory)(this.root)
    atomic(path.join(this.root, 'companion-native-host.cjs'), this.verified('runtime/companion-native-host.cjs', this.hashes()['runtime/companion-native-host.cjs']))
    atomic(path.join(this.root, 'trusted.json'), JSON.stringify({ extraExtensionIds: extra }))
    const win = this.env.platform === 'win32'
    atomic(this.launcher, this.expectedLauncher(), 0o700)
    for (const browser of new Set([...browsers, ...installed])) {
      const { key, manifest } = this.paths(browser)
      fs.mkdirSync(path.dirname(manifest), { recursive: true, mode: 0o700 })
      atomic(manifest, JSON.stringify({ name: nativeHostName, description: '鸿宝书浏览器伴侣', type: 'stdio', path: this.launcher, allowed_origins: this.origins() }))
      if (win) (this.env.registry ?? registry)('set', key, manifest)
    }
  }
  uninstall(browsers: BrowserKind[]) {
    for (const browser of browsers) {
      const { key, manifest } = this.paths(browser)
      if (this.env.platform === 'win32') {
        const reg = this.env.registry ?? registry
        if (reg('get', key, manifest) === manifest) reg('delete', key, manifest)
      }
      if (fs.existsSync(manifest)) {
        const row = record(JSON.parse(fs.readFileSync(manifest, 'utf8')))
        if (row.name === nativeHostName && row.path === this.launcher) fs.unlinkSync(manifest)
      }
    }
  }
  cleanRuntime() {
    for (const name of ['trusted.json','launch.cmd','launch.sh','companion-native-host.cjs','bridge-endpoint.json']) fs.rmSync(localPath(path.join(this.root, name)), { force: true })
    for (const directory of ['chrome','edge','']) {
      const dir = localPath(path.join(this.root, directory))
      if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir)
    }
  }
  writeEndpoint(value: object) { atomic(path.join(this.root, 'bridge-endpoint.json'), JSON.stringify(value)) }
  removeEndpoint() { fs.rmSync(localPath(path.join(this.root, 'bridge-endpoint.json')), { force: true }) }
}
