// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import { build, createServer } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import viteConfig from '../../vite.config.mts'

const require = createRequire(import.meta.url)
// Load the normal builder entry first so its target/packager cycle is initialized.
require('app-builder-lib')
const asar = require('@electron/asar')
const { FileMatcher, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher.js')
const { AsarPackager } = require('app-builder-lib/out/asar/asarUtil.js')
const { readAsarHeader, readAsarJson } = require('app-builder-lib/out/asar/asar.js')
const { checkFileInArchive } = require('app-builder-lib/out/asar/asarFileChecker.js')
const { computeData } = require('app-builder-lib/out/asar/integrity.js')
const { default: MsiTarget } = require('app-builder-lib/out/targets/MsiTarget.js')
const universalDirectory = path.dirname(require.resolve('@electron/universal'))
const { AppFileType, compareDirectories, getAllAppFiles, matchGlob } = await import(pathToFileURL(path.join(universalDirectory, 'file-utils.js')).href)
const { generateAsarIntegrity, mergeASARs } = await import(pathToFileURL(path.join(universalDirectory, 'asar-utils.js')).href)

const rawFs = process.versions.electron ? require('original-fs') : fs
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const { build: packageBuild } = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function createArtifactDir(scope, prefix) {
  const root = path.join(repositoryRoot, '.tmp/test-artifacts', scope)
  fs.mkdirSync(root, { recursive: true })
  return { root, directory: fs.mkdtempSync(path.join(root, prefix)) }
}

async function cleanupArtifactDir(root, directory, { fsApi = fs, maxRetries = 3, retryDelay = 20 } = {}) {
  const relative = path.relative(root, path.resolve(directory))
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Invalid test fixture cleanup path')
  }
  await fsApi.promises.rm(directory, { recursive: true, force: true, maxRetries, retryDelay })
}

describe('Electron Windows resource compatibility', () => {
  it('round-trips the development icon and packaged metadata through the same resedit implementation', async () => {
    const { root, directory } = createArtifactDir('resedit', 'resources-')
    try {
      const builderRequire = createRequire(require.resolve('app-builder-lib'))
      expect(builderRequire.resolve('resedit')).toBe(require.resolve('resedit'))
      const { NtExecutable, NtExecutableResource, Resource } = await import('resedit')
      const { ensureElectronDevIcon } = require('../build/ensure-electron-dev-icon.cjs')
      const { editWindowsResources } = require('app-builder-lib/out/util/resEdit.js')
      const file = path.join(directory, 'fixture.exe')
      const iconPath = path.join(repositoryRoot, 'public/icon.ico')
      fs.writeFileSync(file, Buffer.from(NtExecutable.createEmpty().generate()))
      const read = () => NtExecutableResource.from(NtExecutable.from(fs.readFileSync(file))).entries
      const strings = () => Resource.VersionInfo.fromEntries(read())[0].getStringValues({ lang: 1033, codepage: 1200 })
      const options = { platform: 'win32', exePath: file, productName: '开发版', iconPath, notifyShell: false, silent: true }
      expect(ensureElectronDevIcon(options).status).toBe('updated')
      expect(ensureElectronDevIcon(options).status).toBe('up-to-date')
      expect(strings()).toMatchObject({ ProductName: '开发版' })
      expect(Resource.IconGroupEntry.fromEntries(read()).length).toBeGreaterThan(0)
      await editWindowsResources({
        file, iconPath, fileVersion: '1.2.3', productVersion: '1.2.3', versionStrings: { ProductName: '鸿宝书' },
      })
      expect(strings()).toMatchObject({ ProductName: '鸿宝书', FileVersion: '1.2.3' })
      expect(Resource.IconGroupEntry.fromEntries(read()).length).toBeGreaterThan(0)
    } finally { await cleanupArtifactDir(root, directory) }
  })
})

describe('Electron packaging plist compatibility', () => {
  it('uses one parser for the builder, macOS signing and universal entry points', async () => {
    const paths = ['app-builder-lib', '@electron/osx-sign', '@electron/universal']
      .map(name => createRequire(require.resolve(name)).resolve('plist'))
    expect(new Set(paths).size).toBe(1)
    const plist = require(paths[0])
    expect((await import(pathToFileURL(paths[0]).href)).parse).toBeTypeOf('function')
    expect((await import('@electron/universal')).makeUniversalApp).toBeTypeOf('function')
    expect(require('@electron/osx-sign').signAsync).toBeTypeOf('function')
    const { savePlistFile, parsePlistFile } = require('app-builder-lib/out/util/plist.js')
    const { root, directory } = createArtifactDir('plist', 'builder-')
    try {
      const filename = path.join(directory, 'Info.plist')
      const info = { CFBundleName: '鸿宝书 & HBS', CFBundleVersion: '1.0.3', NSHighResolutionCapable: true,
        CFBundleDocumentTypes: [{ CFBundleTypeExtensions: ['md', 'txt'] }], testInteger: 9007199254740993n,
        ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: sha256('content') } } }
      await savePlistFile(filename, info)
      expect(await parsePlistFile(filename)).toEqual(info)
      expect(plist.parse(plist.buildBinary(info))).toEqual(info)
      const entitlements = path.join(repositoryRoot, 'node_modules/@electron/osx-sign/entitlements')
      const names = fs.readdirSync(entitlements).filter(name => name.endsWith('.plist'))
      expect(names.length).toBeGreaterThan(0)
      for (const name of names) {
        const content = plist.parse(fs.readFileSync(path.join(entitlements, name), 'utf8'))
        expect(plist.parse(plist.build(content))).toEqual(content)
      }
    } finally { await cleanupArtifactDir(root, directory) }
  })
})

function writeFixture(root, relative, content) {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

describe('security dependency compatibility', () => {
  it('round-trips update metadata with the patched YAML parsers resolved by builder and updater', () => {
    const builder = createRequire(require.resolve('app-builder-lib'))
    const updater = createRequire(require.resolve('electron-updater'))
    for (const consumer of [builder, updater]) {
      expect(consumer('semver').satisfies(consumer('js-yaml/package.json').version, '^4.3.3')).toBe(true)
    }
    const metadata = { version: '1.2.3', files: [{ url: 'app-x64.exe', size: 4096, sha512: 'fixture' }] }
    expect(updater('js-yaml').load(builder('js-yaml').dump(metadata))).toEqual(metadata)
  })

  it('uses patched range parsers for update channels and packaging', () => {
    const builder = createRequire(require.resolve('app-builder-lib'))
    const updater = createRequire(require.resolve('electron-updater'))
    const pool = createRequire(builder.resolve('tiny-async-pool'))
    for (const consumer of [builder, updater, pool]) {
      const semver = consumer('semver')
      const installed = consumer('semver/package.json').version
      expect(semver.satisfies(installed, '^5.7.3 || ^6.3.2 || >=7.8.6')).toBe(true)
      expect(semver.gt('1.2.0', '1.2.0-beta.1')).toBe(true)
      expect(semver.satisfies('1.2.0-beta.1', '^1.0.0')).toBe(false)
    }
  })

  it('round-trips builder archives with the file and streamed header extraction APIs', async () => {
    const builder = createRequire(require.resolve('app-builder-lib'))
    const rebuild = createRequire(require.resolve('@electron/rebuild'))
    const gyp = createRequire(rebuild.resolve('node-gyp'))
    const { root, directory } = createArtifactDir('dependency-security', 'tar-')
    try {
      const source = path.join(directory, 'source')
      const file = path.join(directory, 'headers.tar.gz')
      writeFixture(source, 'include/node.h', 'header')
      writeFixture(source, 'README.txt', 'notes')
      await builder('tar').create({ cwd: source, file, portable: true, prefix: 'package', gzip: true }, ['.'])
      const unpacked = path.join(directory, 'unpacked')
      fs.mkdirSync(unpacked)
      await builder('tar').extract({ file, cwd: unpacked, strip: 1 })
      expect(fs.readFileSync(path.join(unpacked, 'README.txt'), 'utf8')).toBe('notes')
      const headers = path.join(directory, 'headers')
      fs.mkdirSync(headers)
      const input = fs.createReadStream(file)
      try {
        await gyp('tar').extract({
          input: input.iterator({ destroyOnReturn: false }), cwd: headers, strip: 1, filter: name => name.endsWith('.h'),
        })
      } finally { input.destroy() }
      expect(fs.readFileSync(path.join(headers, 'include/node.h'), 'utf8')).toBe('header')
      expect(fs.existsSync(path.join(headers, 'README.txt'))).toBe(false)
    } finally { await cleanupArtifactDir(root, directory) }
  })

  const monacoSanitizer = path.join(repositoryRoot, 'node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js')
  const installedSanitizer = path.join(repositoryRoot, 'node_modules/dompurify/dist/purify.es.mjs')
  const probeEntry = '\0hbs-monaco-sanitizer-probe'
  // Run pollution probes in a child process so they cannot alter Vitest or other dependencies.
  const katexPrototypeProbe = String.raw`
    import { createRequire } from 'node:module'
    import { pathToFileURL } from 'node:url'
    const owner = process.argv[1]
    const resolve = createRequire(owner)
    const { default: katex } = await import(pathToFileURL(resolve.resolve('katex')).href)
    const source = '\\href{javascript:alert(1)}{link}\\includegraphics{https://example.invalid/math.png}'
    const options = () => ({ strict: 'ignore', throwOnError: false })
    const render = (tex, settings = options()) => {
      try { return katex.renderToString(tex, settings) }
      catch (error) { return 'error:' + error.message }
    }
    const blocked = html => !html.startsWith('error:') && !/<(?:a|img)\s/u.test(html)
    const polluted = (key, value, action) => {
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, key)
      Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value })
      try { return action() }
      finally {
        if (previous) Object.defineProperty(Object.prototype, key, previous)
        else delete Object.prototype[key]
      }
    }
    const macro = '\\hbsPollutedMacro'
    const grouped = '{\\def\\hbsPollutedMacro{local}}x'
    // A known function isolates macro lookup from undefined-command diagnostics.
    const fraction = '\\frac{1}{2}'
    const baseline = render(source)
    const normalFraction = render(fraction)
    const normalGroup = render(grouped)
    const inheritedOptions = Object.assign(Object.create({ trust: true }), options())
    const result = {
      ordinaryMath: render('x^2').includes('class="katex"'),
      explicitTrustedOption: /<a\s/u.test(render(source, { ...options(), trust: true })),
      explicitMacro: !render(macro, { ...options(), macros: { [macro]: 'x' } }).includes('katex-error'),
      inheritedOptions: blocked(render(source, inheritedOptions)),
      inheritedTrust: polluted('trust', true, () => blocked(render(source))),
      inheritedDefault: polluted('default', true, () => render(source) === baseline),
      inheritedProcessor: polluted('processor', value => value === false ? true : value, () => blocked(render(source, { ...options(), trust: false }))),
      inheritedMacro: polluted('\\frac', 'inherited', () => render(fraction) === normalFraction),
      restoredMacro: polluted(macro, 'inherited', () => {
        const macros = {}
        const html = render(grouped, { ...options(), macros })
        return html === normalGroup && !Object.hasOwn(macros, macro)
      }),
    }
    process.stdout.write(JSON.stringify(result))
  `

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  function rendererConfig(command) {
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '1')
    return viteConfig({ command, mode: command === 'serve' ? 'development' : 'production' })
  }

  it.each(['katex', 'rehype-katex', 'micromark-extension-math'])('keeps the KaTeX renderer used by %s independent of inherited options and macros', (owner) => {
    const result = JSON.parse(execFileSync(
      process.execPath,
      ['--input-type=module', '-e', katexPrototypeProbe, require.resolve(owner)],
      { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ))
    expect(result).toEqual({
      ordinaryMath: true,
      explicitTrustedOption: true,
      explicitMacro: true,
      inheritedOptions: true,
      inheritedTrust: true,
      inheritedDefault: true,
      inheritedProcessor: true,
      inheritedMacro: true,
      restoredMacro: true,
    })
  })

  it('keeps the Mammoth CLI usable with the dependency that removes sprintf-js', () => {
    const help = execFileSync(process.execPath, [require.resolve('mammoth/bin/mammoth'), '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    expect(help).toContain('docx-path')
    expect(help).toContain('--output-format')
  })

  it('resolves Monaco to the installed sanitizer in the development server', async () => {
    const config = rendererConfig('serve')
    const server = await createServer({ ...config, configFile: false, plugins: [], server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true, include: [] } })
    try {
      const resolved = await server.environments.client.pluginContainer.resolveId('./dompurify/dompurify.js', monacoSanitizer)
      expect(path.normalize(resolved.id)).toBe(path.normalize(installedSanitizer))
    } finally {
      await server.close()
    }
  })

  it.each([false, true])('checks the executed Monaco production bundle (old-copy control: %s)', async (oldCopyControl) => {
    const config = rendererConfig('build')
    const alias = { ...config.resolve.alias }
    if (oldCopyControl) delete alias['./dompurify/dompurify.js']
    const modules = []
    const output = await build({
      configFile: false,
      root: repositoryRoot,
      logLevel: 'silent',
      resolve: { ...config.resolve, alias },
      plugins: [{
        name: 'hbs-monaco-sanitizer-probe',
        resolveId(id) { if (id === probeEntry) return id },
        load(id) { if (id === probeEntry) return 'export { sanitizeHtml } from "monaco-editor/base/browser/domSanitize.js"' },
        generateBundle() { modules.push(...this.getModuleIds()) },
      }],
      build: { write: false, minify: false, rollupOptions: { input: probeEntry, preserveEntrySignatures: 'strict', output: { format: 'iife', name: 'MonacoSanitizerProbe' } } },
    })
    const normalized = modules.map((id) => id.replace(/\\/gu, '/'))
    expect(normalized.some((id) => id.endsWith('/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js'))).toBe(oldCopyControl)
    expect(normalized).toContain(monacoSanitizer.replace(/\\/gu, '/'))
    if (oldCopyControl) return
    expect(normalized).toContain(installedSanitizer.replace(/\\/gu, '/'))
    const chunk = output.output.find((item) => item.type === 'chunk' && item.isEntry)
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only', url: 'https://editor.test/' })
    try {
      dom.window.eval(chunk.code)
      const html = String(dom.window.MonacoSanitizerProbe.sanitizeHtml('<b>Keep</b><img src="https://example.test/image.png" onerror="alert(1)"><a href="javascript:alert(1)">Link</a><script>alert(1)</script>'))
      const content = dom.window.document.createElement('div')
      content.innerHTML = html
      expect(content.querySelector('b')?.textContent).toBe('Keep')
      expect(content.querySelector('img')?.getAttribute('src')).toBe('https://example.test/image.png')
      expect(content.querySelector('img')?.hasAttribute('onerror')).toBe(false)
      expect(content.querySelector('a')?.hasAttribute('href')).toBe(false)
      expect(content.querySelector('script')).toBeNull()
    } finally {
      dom.window.close()
    }
  })
})

describe('dependency matching consumers', () => {
  function filterFor(patterns, root = repositoryRoot) {
    const matcher = new FileMatcher(root, root, (value) => value, patterns)
    const filter = matcher.createFilter()
    return (relative, isDirectory = false) => filter(path.join(root, relative), { isDirectory: () => isDirectory })
  }

  it('ships production JSX, Office codecs, licenses and Bash WASM without their unused distributions', () => {
    const matcher = getNodeModuleFileMatcher(repositoryRoot, repositoryRoot,
      value => value.replaceAll('${platform}', 'win32').replaceAll('${arch}', 'x64'), packageBuild.win,
      { config: packageBuild, debugLogger: { isEnabled: false } })
    const filter = matcher.createFilter()
    const selected = file => filter(path.join(repositoryRoot, 'node_modules', file), { isDirectory: () => false })
    for (const file of [
      'react/index.js', 'react/jsx-runtime.js', 'react/jsx-dev-runtime.js', 'react/cjs/react.production.js',
      'react-dom/client.js', 'react-dom/cjs/react-dom-client.production.js', 'scheduler/cjs/scheduler.production.js',
      'xlsx/xlsx.js', 'xlsx/dist/cpexcel.js', 'xlsx/dist/LICENSE', 'mammoth/lib/index.js',
      'jszip/lib/index.js', 'pako/index.js', '@mixmark-io/domino/lib/index.js',
      'web-tree-sitter/web-tree-sitter.cjs', 'web-tree-sitter/web-tree-sitter.wasm', 'tree-sitter-bash/tree-sitter-bash.wasm',
    ]) {
      expect(fs.existsSync(path.join(repositoryRoot, 'node_modules', file)), file).toBe(true)
      expect(selected(file), file).toBe(true)
    }
    for (const file of [
      'ws/index.js', 'react/cjs/react.development.js', 'react-dom/cjs/react-dom-client.development.js',
      'scheduler/cjs/scheduler.development.js', 'xlsx/xlsx.mjs', 'xlsx/dist/xlsx.full.min.js', 'xlsx/dist/xlsx.zahl.mjs',
      'xlsx/dist/cpexcel.full.mjs', 'mammoth/mammoth.browser.js', 'mammoth/mammoth.browser.min.js',
      'pako/dist/pako.js', 'jszip/dist/jszip.min.js', 'web-tree-sitter/debug/web-tree-sitter.wasm',
      '@mixmark-io/domino/.yarn/plugins/@yarnpkg/plugin-version.cjs',
    ]) expect(selected(file), file).toBe(false)
  })

  it('keeps application bundles, native unpacking and installed plugin resources selected', () => {
    const application = filterFor(packageBuild.files)
    expect(application('dist/index.html')).toBe(true)
    expect(application('dist/.vite/manifest.json')).toBe(true)
    expect(application('dist-electron/programmatic-worker.js')).toBe(true)
    expect(application('dist', true)).toBe(true)
    expect(application('src/private.ts')).toBe(false)

    const unpack = filterFor(packageBuild.asarUnpack)
    expect(unpack('node_modules/sharp/lib/index.js')).toBe(true)
    expect(unpack('node_modules/@img/sharp-win32-x64/lib/sharp.node')).toBe(true)
    expect(unpack('node_modules/sharp', true)).toBe(true)
    expect(unpack('node_modules/pdfjs-dist/legacy/build/pdf.mjs')).toBe(true)
    expect(unpack('node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).toBe(true)
    expect(unpack('node_modules/pdfjs-dist/wasm/openjpeg.wasm')).toBe(true)
    expect(unpack('node_modules/pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap')).toBe(true)
    expect(unpack('node_modules/pdfjs-dist/standard_fonts/FoxitSans.pfb')).toBe(true)
    expect(unpack('node_modules/@napi-rs/canvas/index.js')).toBe(true)
    expect(unpack('node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node')).toBe(true)
    expect(unpack('node_modules/@napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node')).toBe(true)
    expect(unpack('node_modules/unrelated/index.js')).toBe(false)

    const plugins = packageBuild.extraResources.find((resource) => resource.from === 'build/plugins')
    const plugin = filterFor(plugins.filter)
    for (const name of ['browser', 'browser-control', 'terminal', 'diff', 'office']) {
      expect(plugin(`${name}/main.js`)).toBe(true)
      expect(plugin(name, true)).toBe(true)
    }
    expect(plugin('unrelated/main.js')).toBe(false)
  })

  it('preserves dotfiles, brace patterns, literal brackets and ordered exclusions', () => {
    const match = filterFor(['notes/**/*.{md,txt}', '!notes/private/**/*'])
    expect(match('notes/.hidden.md')).toBe(true)
    expect(match('notes/章节/内容.txt')).toBe(true)
    expect(match('notes/private/secret.md')).toBe(false)
    expect(match('notes/image.png')).toBe(false)
    expect(match('notes/章节', true)).toBe(true)
    const bracket = filterFor(['notes/[[]draft[]].md'])
    expect(bracket('notes/[draft].md')).toBe(true)
    expect(bracket('notes/draft.md')).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')('matches the same resources under drive and UNC roots', () => {
    for (const root of ['C:\\HBS 应用\\resources', '\\\\server\\share\\HBS 应用']) {
      const match = filterFor(['assets/**/*.{js,json}', '!assets/private/**/*'], root)
      expect(match('assets/.metadata.json')).toBe(true)
      expect(match('assets/插件/main.js')).toBe(true)
      expect(match('assets/插件', true)).toBe(true)
      expect(match('assets/private/token.json')).toBe(false)
      expect(match('assets/插件/readme.txt')).toBe(false)
      expect(match('outside/main.js')).toBe(false)
    }
  })
})

describe.each(['msi', 'msiWrapped'])('%s template dependency compatibility', (name) => {
  const scenarios = [
    { name: 'assisted per-user', assisted: true, perMachine: false, icon: false, runAfterFinish: true, desktop: true, startMenu: true },
    { name: 'one-click per-user', assisted: false, perMachine: false, icon: true, runAfterFinish: true, desktop: false, startMenu: true },
    { name: 'assisted per-machine', assisted: true, perMachine: true, icon: false, runAfterFinish: false, desktop: true, startMenu: false },
    { name: 'one-click per-machine', assisted: false, perMachine: true, icon: true, runAfterFinish: false, desktop: true, startMenu: true },
  ]
  let rendered

  afterEach(() => {
    rendered?.window.close()
    rendered = undefined
  })

  function templateData(scenario) {
    return {
      productId: '5eae82b7-954e-4a7b-976b-c4555a6882ea',
      productName: '鸿宝书 & <工具> "工作台"',
      upgradeCode: '0A5704F1-532B-46DF-B761-92E5AA2E1E23',
      version: '0.1.0',
      manufacturer: 'HBS & Co <研发>',
      compressionLevel: 'high',
      installationDirectoryWixName: '鸿宝书 & 文档',
      iconId: 'HbsIcon.exe',
      iconPath: scenario.icon ? 'C:\\HBS & 工作台\\icon.ico' : null,
      programFilesId: scenario.perMachine ? 'ProgramFiles64Folder' : 'ProgramFilesFolder',
      menuCategory: scenario.icon ? 'HBS & Co' : null,
      isRunAfterFinish: scenario.runAfterFinish,
      isAssisted: scenario.assisted,
      isPerMachine: scenario.perMachine,
      isCreateDesktopShortcut: scenario.desktop,
      isCreateStartMenuShortcut: scenario.startMenu,
      dirs: '<Directory Id="docs" Name="文档"/>',
      files: '<Component Id="app"><File Source="C:\\HBS\\app.exe"/></Component>',
      exeSourcePath: 'C:\\HBS & 工作台\\Setup.exe',
      impersonate: scenario.perMachine ? 'no' : 'yes',
      wrappedInstallerArgs: '/S /D="C:\\应用 & docs"',
    }
  }

  it.each(scenarios)('preserves $name settings and XML data', async (scenario) => {
    // Exercise the installed target's real template loading, conversion and EJS compile call.
    const target = new MsiTarget({ config: {}, platformSpecificBuildOptions: {} }, '', name)
    const compile = await target.projectTemplate.value
    const data = templateData(scenario)
    rendered = new JSDOM(compile(data), { contentType: 'text/xml' })
    const document = rendered.window.document
    const element = (selector) => document.querySelector(selector)
    const attribute = (selector, key) => element(selector)?.getAttribute(key)

    expect(document.documentElement.localName).toBe('Wix')
    expect(attribute('Product', 'Name')).toBe(data.productName)
    expect(attribute('Product', 'Manufacturer')).toBe(data.manufacturer)
    expect(attribute('Product', 'UpgradeCode')).toBe(data.upgradeCode)
    expect(attribute('Product', 'Version')).toBe(data.version)
    expect(attribute('MediaTemplate', 'CompressionLevel')).toBe('high')
    expect(Boolean(element('Icon'))).toBe(scenario.icon)
    if (scenario.icon) {
      expect(attribute('Icon', 'SourceFile')).toBe(data.iconPath)
      expect(attribute('Property[Id="ARPPRODUCTICON"]', 'Value')).toBe(data.iconId)
    }

    if (name === 'msi') {
      expect(attribute('Product', 'Id')).toBe('*')
      expect(attribute('Property[Id="ALLUSERS"]', 'Value')).toBe(scenario.perMachine ? '1' : '2')
      expect(Boolean(element('UIRef[Id="WixUI_InstallDir"]'))).toBe(scenario.assisted)
      expect(Boolean(element('Directory[Id="DesktopFolder"]'))).toBe(scenario.desktop)
      expect(Boolean(element('Directory[Id="ProgramMenuFolder"]'))).toBe(scenario.startMenu)
      expect(attribute('Directory[Id="APPLICATIONFOLDER"]', 'Name')).toBe(data.installationDirectoryWixName)
      expect(attribute('Directory[Id="COMPANYDIR"]', 'Name') ?? null).toBe(data.menuCategory)
      expect(Boolean(element('Directory[Id="' + data.programFilesId + '"]'))).toBe(true)
      expect(Boolean(element('CustomAction[Id="runAfterFinish"]'))).toBe(scenario.runAfterFinish)
      expect(Boolean(element('UI Publish[Event="DoAction"][Value="runAfterFinish"]'))).toBe(scenario.assisted && scenario.runAfterFinish)
      expect(Boolean(element('InstallExecuteSequence Custom[Action="runAfterFinish"]'))).toBe(!scenario.assisted && scenario.runAfterFinish)
      expect(attribute('Directory[Id="docs"]', 'Name')).toBe('文档')
      expect(attribute('ComponentGroup[Id="ProductComponents"] Component[Id="app"] File', 'Source')).toBe('C:\\HBS\\app.exe')
    } else {
      expect(attribute('Product', 'Id')).toBe(data.productId)
      expect(attribute('Binary[Id="WrappedExe"]', 'SourceFile')).toBe(data.exeSourcePath)
      expect(attribute('CustomAction[Id="RunInstaller"]', 'Impersonate')).toBe(data.impersonate)
      expect(attribute('CustomAction[Id="RunInstaller"]', 'ExeCommand')).toBe(data.wrappedInstallerArgs)
      expect(attribute('CustomAction[Id="RunInstaller"]', 'Execute')).toBe('deferred')
      expect(attribute('Feature[Id="EmptyFeature"]', 'Level')).toBe('0')
      expect(attribute('InstallExecuteSequence Custom[Action="RunInstaller"]', 'After')).toBe('ProcessComponents')
    }
  })
})

describe('installed ASAR packaging consumers', () => {
  const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
  const packageData = { name: 'hbs-asar-fixture', version: '0.1.0', author: 'HBS', productName: '鸿宝书' }
  let artifactRoot
  let directory
  let previousNoAsar

  beforeEach(() => {
    // electron-builder runs in ordinary Node; keep Electron's virtual .asar fs out of its raw archive I/O.
    previousNoAsar = process.noAsar
    process.noAsar = true
    ;({ root: artifactRoot, directory } = createArtifactDir('dependency-asar', 'archive-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    asar.uncacheAll()
    // Builder emits app.asar; Electron's patched fs would traverse it as a directory.
    try {
      await cleanupArtifactDir(artifactRoot, directory, { fsApi: rawFs })
    } finally {
      process.noAsar = previousNoAsar
    }
  })

  function fileSet(src, destination, files, transformedFiles) {
    return { src, destination, files, metadata: new Map(files.map((file) => [file, fs.lstatSync(file)])), transformedFiles }
  }

  it('probes the packaged SQLite binding and rejects stale engines even if the development module is current', async () => {
    const { verifyPackagedSqlite } = require('../build/ensure-electron-native.cjs')
    const installed = path.dirname(require.resolve('better-sqlite3/package.json'))
    const source = path.join(directory, 'app')
    const sqlite = path.join(source, 'node_modules/better-sqlite3')
    const binding = [
      'build/Debug/better_sqlite3.node', 'build/Release/better_sqlite3.node',
      `prebuilds/${process.platform}-${process.arch}.node`,
    ].find(name => fs.existsSync(path.join(installed, name)))
    expect(binding).toBeDefined()
    for (const name of ['lib', 'package.json', binding]) {
      fs.cpSync(path.join(installed, name), path.join(sqlite, name), { recursive: true })
    }
    await asar.createPackageWithOptions(source, path.join(directory, 'app.asar'), { unpack: '**/*.node' })
    expect(() => verifyPackagedSqlite(directory)).not.toThrow()

    const stale = path.join(directory, 'stale')
    writeFixture(stale, 'app/node_modules/better-sqlite3/index.js', `module.exports = class {
      prepare() { return { get: () => ({ sqlite: '3.54.1', fts5: 1 }) } }
      close() {}
    }`)
    await asar.createPackage(path.join(stale, 'app'), path.join(stale, 'app.asar'))
    expect(() => verifyPackagedSqlite(stale)).toThrow('Loaded SQLite 3.54.1')
  })

  it('preserves ordering, Unicode and hidden files, binary bytes and unpack options', async () => {
    const source = path.join(directory, 'source')
    const archive = path.join(directory, 'direct.archive')
    const files = new Map([
      ['z.txt', Buffer.from('ordered first')],
      ['package.json', Buffer.from(JSON.stringify(packageData))],
      ['docs/章节/readme.txt', Buffer.from('unpacked documentation')],
      ['native/路径/binding.node', binary],
      ['.hidden.json', Buffer.from('{"hidden":true}')],
    ])
    for (const [relative, bytes] of files) writeFixture(source, relative, bytes)
    const ordering = writeFixture(directory, 'ordering.txt', 'z.txt\npackage.json\n')

    await asar.createPackageWithOptions(source, archive, { ordering, unpack: '*.node', unpackDir: 'docs' })

    for (const [relative, bytes] of files) expect(asar.extractFile(archive, path.normalize(relative))).toEqual(bytes)
    expect(asar.statFile(archive, 'z.txt').unpacked).not.toBe(true)
    expect(asar.statFile(archive, path.normalize('docs/章节/readme.txt')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('native/路径/binding.node')).unpacked).toBe(true)
    const listed = asar.listPackage(archive).map((file) => file.replaceAll('\\', '/'))
    expect(listed.indexOf('/z.txt')).toBeLessThan(listed.indexOf('/package.json'))
    expect(listed).toContain('/.hidden.json')
  })

  it('honors absolute glob exclusions in ASAR while retaining public siblings and dotfiles', async () => {
    const source = path.join(directory, 'source')
    const archive = path.join(directory, 'filtered.archive')
    writeFixture(source, 'public/.metadata.json', '{}')
    writeFixture(source, 'private/hidden.json', '{}')
    writeFixture(source, 'private/.local', 'private')
    writeFixture(source, 'private-copy/visible.json', '{}')
    const ignore = path.join(source, 'private').replaceAll('\\', '/') + '/**'
    await asar.createPackageWithOptions(source, archive, { globOptions: { ignore: [ignore] } })
    const files = asar.listPackage(archive).map(file => file.replaceAll('\\', '/'))
    expect(files).toContain('/public/.metadata.json')
    expect(files).toContain('/private-copy/visible.json')
    expect(files.some(file => file.startsWith('/private/'))).toBe(false)
  })

  it('packs real builder streams, transformed bytes and native resources with valid integrity', async () => {
    const source = path.join(directory, 'source')
    const app = path.join(source, 'app')
    const modules = path.join(source, 'node_modules')
    const staged = path.join(directory, 'staged')
    const resources = path.join(directory, 'resources')
    const transformed = Buffer.from('transformed application content')
    const appFiles = [writeFixture(app, 'z.js', 'original application'), writeFixture(app, 'a.js', 'application first'), writeFixture(app, 'package.json', JSON.stringify(packageData))]
    const moduleFiles = [
      writeFixture(modules, 'sharp/build/Release/sharp.node', binary),
      writeFixture(modules, 'sharp/index.js', 'dependency first'),
      writeFixture(modules, 'pdfjs-dist/legacy/build/pdf.mjs', 'export function getDocument() {}'),
      writeFixture(modules, 'pdfjs-dist/legacy/build/pdf.worker.mjs', 'export const WorkerMessageHandler = {}'),
      writeFixture(modules, 'pdfjs-dist/wasm/openjpeg.wasm', binary),
      writeFixture(modules, 'pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap', binary),
      writeFixture(modules, 'pdfjs-dist/standard_fonts/FoxitSans.pfb', binary),
      writeFixture(modules, '@napi-rs/canvas/index.js', 'module.exports = {}'),
      writeFixture(modules, '@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node', binary),
    ]
    const unpackPattern = new FileMatcher(source, source, (value) => value, packageBuild.asarUnpack).createFilter()
    const packager = new AsarPackager({ info: { getWorkspaceRoot: async () => source } }, {
      resourcePath: resources, defaultDestination: staged, options: {}, unpackPattern,
    })

    await packager.pack([
      fileSet(app, staged, appFiles, new Map([[0, transformed]])),
      fileSet(modules, path.join(staged, 'node_modules'), moduleFiles),
    ])

    const archive = path.join(resources, 'app.asar')
    const expected = new Map([
      ['a.js', Buffer.from('application first')], ['z.js', transformed], ['package.json', Buffer.from(JSON.stringify(packageData))],
      ['node_modules/sharp/build/Release/sharp.node', binary], ['node_modules/sharp/index.js', Buffer.from('dependency first')],
    ])
    for (const [relative, bytes] of expected) {
      expect(asar.extractFile(archive, path.normalize(relative))).toEqual(bytes)
      const stat = asar.statFile(archive, path.normalize(relative))
      if (!stat.unpacked) expect(stat.integrity.hash).toBe(sha256(bytes))
    }
    expect(asar.statFile(archive, path.normalize('node_modules/sharp/build/Release/sharp.node')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/pdfjs-dist/legacy/build/pdf.mjs')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/pdfjs-dist/wasm/openjpeg.wasm')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/pdfjs-dist/standard_fonts/FoxitSans.pfb')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/@napi-rs/canvas/index.js')).unpacked).toBe(true)
    expect(asar.statFile(archive, path.normalize('node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node')).unpacked).toBe(true)
    const { header } = await readAsarHeader(archive)
    const entries = Object.keys(JSON.parse(header).files)
    expect(entries[0]).toBe('node_modules')
    expect(entries.indexOf('a.js')).toBeLessThan(entries.indexOf('z.js'))
    expect(await readAsarJson(archive, 'package.json')).toEqual(packageData)
    expect((await checkFileInArchive(archive, 'z.js', 'fixture')).size).toBe(transformed.length)
    const integrity = { algorithm: 'SHA256', hash: sha256(header) }
    expect(await computeData({ resourcesPath: resources, resourcesRelativePath: 'resources', resourcesDestinationPath: resources, extraResourceMatchers: [] }))
      .toEqual({ [path.join('resources', 'app.asar')]: integrity })
    // Use the installed universal helper without replacing its ASAR import.
    expect(generateAsarIntegrity(archive)).toEqual(integrity)
  })

  it.each([
    ['missing entry', 'missing.txt', 'was not found in this archive'],
    ['zero-byte entry', 'empty.txt', 'is corrupted: size 0'],
    ['corrupt archive', 'valid.txt', 'is corrupted:'],
  ])('rejects a %s through the installed builder checker', async (scenario, entry, reason) => {
    const source = path.join(directory, 'source')
    writeFixture(source, 'empty.txt', '')
    writeFixture(source, 'valid.txt', 'valid data')
    const archive = path.join(directory, 'negative.archive')
    if (scenario === 'corrupt archive') writeFixture(directory, 'negative.archive', 'not an asar archive')
    else await asar.createPackage(source, archive)

    await expect(checkFileInArchive(archive, entry, 'fixture')).rejects.toThrow(reason)
  })

  it.skipIf(process.platform !== 'win32')('extracts Squirrel metadata from the archive before installer execution', async () => {
    const childProcess = require('node:child_process')
    const spawnPromise = require('electron-winstaller/lib/spawn-promise.js')
    const lodash = require('lodash')
    const { createWindowsInstaller } = require('electron-winstaller')
    const app = path.join(directory, 'installer-app')
    const source = path.join(directory, 'source')
    writeFixture(source, 'package.json', JSON.stringify(packageData))
    fs.mkdirSync(path.join(app, 'resources'), { recursive: true })
    await asar.createPackage(source, path.join(app, 'resources/app.asar'))
    const vendor = path.join(directory, 'vendor')
    writeFixture(vendor, 'Squirrel.exe', 'non-executable copy fixture')
    const stop = new Error('metadata rendered; installer execution not started')
    const failExternal = () => { throw new Error('Unexpected external installer command') }
    const spawnSpy = vi.spyOn(childProcess, 'spawn').mockImplementation(failExternal)
    const execSpy = vi.spyOn(childProcess, 'exec').mockImplementation(failExternal)
    const installerSpawn = vi.spyOn(spawnPromise, 'default').mockImplementation(failExternal)
    const template = lodash.template
    let metadata
    let rendered
    vi.spyOn(lodash, 'template').mockImplementation((text) => (data) => {
      rendered = template(text)(data)
      metadata = data
      throw stop
    })

    await expect(createWindowsInstaller({ appDirectory: app, vendorDirectory: vendor, outputDirectory: path.join(directory, 'output') })).rejects.toBe(stop)

    expect(metadata).toMatchObject({ name: packageData.name, version: packageData.version, title: packageData.productName, authors: packageData.author })
    expect(rendered).toContain(`<id>${packageData.name}</id>`)
    expect(rendered).toContain(`<title>${packageData.productName}</title>`)
    expect(installerSpawn).not.toHaveBeenCalled()
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(execSpy).not.toHaveBeenCalled()
  })
})

describe('installed universal dependency consumers', () => {
  let artifactRoot
  let directory
  let previousNoAsar

  beforeEach(() => {
    previousNoAsar = process.noAsar
    process.noAsar = true
    ;({ root: artifactRoot, directory } = createArtifactDir('dependency-universal', 'universal-'))
  })

  afterEach(async () => {
    asar.uncacheAll()
    try {
      await cleanupArtifactDir(artifactRoot, directory)
    } finally {
      process.noAsar = previousNoAsar
    }
  })

  function applicationTrees() {
    const left = path.join(directory, 'x64')
    const right = path.join(directory, 'arm64')
    for (const root of [left, right]) {
      writeFixture(root, 'package.json', '{"name":"hbs-universal-fixture","version":"0.1.0","main":"index.js"}')
      writeFixture(root, 'index.js', 'module.exports = "shared application";')
    }
    return { left, right }
  }

  describe('installed universal matching and directory consumers', () => {
    it.each([
      ['Contents/Resources/a.node', '!*.txt', true],
      ['Contents/Resources/a.node', '#*.node', false],
      ['Contents/Resources/a.node', '**/../Resources/*.node', false],
      ['Contents/Resources/a.node', '*.node', true],
      ['Contents/Resources/.a.node', '*.node', false],
      ['Contents/Resources/a.node', '*.{node,dylib}', true],
      ['Contents/Resources/a.node', '@(a|b).node', true],
      ['Contents/Resources/[a].node', '[[]a[]].node', true],
      ['Contents/Resources/Foo.node', 'foo.node', false],
    ])('preserves matching of %s against %s', (filename, pattern, expected) => {
      expect(matchGlob(filename, pattern)).toBe(expected)
    })

    it.each(['left', 'right'])('retains nested empty-directory differences unique to %s', async (side) => {
      const roots = applicationTrees()
      fs.mkdirSync(path.join(roots[side], 'nested/empty'), { recursive: true })

      const differences = (await compareDirectories(roots.left, roots.right)).filter((entry) => entry.state !== 'equal')

      expect(differences.some((entry) => entry.state === side && entry.relativePath === 'nested')).toBe(true)
      if (side === 'left') expect(differences.some((entry) => entry.name1 === 'empty')).toBe(true)
    })

    it('keeps equal directory trees equal and compares real file content', async () => {
      const { left, right } = applicationTrees()
      for (const root of [left, right]) fs.mkdirSync(path.join(root, 'nested/empty'), { recursive: true })
      expect((await compareDirectories(left, right)).filter((entry) => entry.state !== 'equal')).toEqual([])

      writeFixture(right, 'index.js', 'module.exports = "changed application";')
      const differences = (await compareDirectories(left, right)).filter((entry) => entry.state !== 'equal')
      expect(differences).toEqual([{ state: 'distinct', name1: 'index.js', relativePath: '' }])
    })

    it('preserves directory differences after excluding already-merged Mach-O files', async () => {
      const { left, right } = applicationTrees()
      writeFixture(left, 'native/binding.node', 'x64 binary bytes')
      writeFixture(right, 'native/binding.node', 'arm64 binary bytes')
      fs.mkdirSync(path.join(left, 'nested/empty'), { recursive: true })
      const differences = (await compareDirectories(left, right)).filter((entry) => entry.state !== 'equal')
      const knownMerged = new Set([path.join('Contents', 'Resources', 'app', 'native/binding.node')])
      // Preserve the metadata consumed by makeUniversalApp's existing lipo exclusion.
      const remaining = differences.filter((entry) => !entry.name1
        || !knownMerged.has(path.join('Contents', 'Resources', 'app', entry.relativePath, entry.name1)))

      expect(remaining.some((entry) => entry.name1 === 'binding.node')).toBe(false)
      expect(remaining.some((entry) => entry.name1 === 'empty' && entry.relativePath === 'nested')).toBe(true)
    })

    it('detects file/directory conflicts without reading a directory as file content', async () => {
      const { left, right } = applicationTrees()
      fs.mkdirSync(path.join(left, 'entry'))
      writeFixture(right, 'entry', 'ordinary file content')

      expect((await compareDirectories(left, right)).some((entry) => entry.state !== 'equal')).toBe(true)
    })

    it('retains single-architecture unpacked classification without reclassifying outside Mach-O files', async () => {
      const nativeBytes = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])
      writeFixture(directory, 'Contents/Resources/app.asar.unpacked/native.node', nativeBytes)
      writeFixture(directory, 'Contents/Resources/app.asar.unpacked/readme.txt', 'plain documentation')
      writeFixture(directory, 'Contents/outside.node', nativeBytes)
      const files = await getAllAppFiles(directory, { singleArchFiles: '!*.txt' })
      const typeOf = (suffix) => files.find((file) => file.relativePath.replaceAll('\\', '/').endsWith(suffix))?.type

      expect(typeOf('app.asar.unpacked/native.node')).toBe(AppFileType.SINGLE_ARCH)
      expect(typeOf('app.asar.unpacked/readme.txt')).toBe(AppFileType.PLAIN)
      expect(typeOf('Contents/outside.node')).toBe(AppFileType.MACHO)
    })
  })

  // universal targets macOS; its ASAR list names use POSIX separators there.
  // Windows verifies the installed matcher/directory/classification helpers above.
  describe.skipIf(process.platform !== 'darwin')('installed universal ASAR merge', () => {
    it.each(['left', 'right'])('requires permission for unique empty directories and files on %s', async (side) => {
      const roots = applicationTrees()
      fs.mkdirSync(path.join(roots[side], 'empty'))
      writeFixture(roots[side], 'only.node', 'single architecture file')
      const x64AsarPath = path.join(directory, 'x64.archive')
      const arm64AsarPath = path.join(directory, 'arm64.archive')
      const outputAsarPath = path.join(directory, 'merged.archive')
      await asar.createPackage(roots.left, x64AsarPath)
      await asar.createPackage(roots.right, arm64AsarPath)
      const options = { x64AsarPath, arm64AsarPath, outputAsarPath }

      await expect(mergeASARs(options)).rejects.toThrow('not covered by allowList rule')
      await mergeASARs({ ...options, singleArchFiles: '!*.txt' })

      expect(asar.listPackage(outputAsarPath)).toContain('/empty')
      expect(asar.extractFile(outputAsarPath, 'only.node').toString()).toBe('single architecture file')
    })
  })
})

describe('installed temp cleanup compatibility', () => {
  // FileShare.None is an OS lock, separate from the explicitly instrumented fault cases.
  const lockSource = String.raw`
$stream = [IO.File]::Open($env:HBS_LOCK_FILE, 'Open', 'ReadWrite', 'None')
try {
  [IO.File]::WriteAllText($env:HBS_LOCK_READY, 'ready')
  $watch = [Diagnostics.Stopwatch]::StartNew()
  while (![IO.File]::Exists($env:HBS_LOCK_START)) {
    if ($watch.ElapsedMilliseconds -gt 8000) { throw 'Lock start was not signaled' }
    [Threading.Thread]::Sleep(5)
  }
  if ($env:HBS_LOCK_MODE -eq 'persistent') {
    while (![IO.File]::Exists($env:HBS_LOCK_RELEASE)) {
      if ($watch.ElapsedMilliseconds -gt 8000) { throw 'Lock release was not signaled' }
      [Threading.Thread]::Sleep(10)
    }
  } else { [Threading.Thread]::Sleep(500) }
} finally {
  $stream.Dispose()
  [IO.File]::WriteAllText($env:HBS_LOCK_DONE, 'released')
}
`

  const workerSource = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fixture = path.resolve(process.env.HBS_TEMP_FIXTURE)
const mode = process.env.HBS_TEMP_MODE
const resultFile = path.join(fixture, 'result.json')
const safe = file => {
  const relative = path.relative(fixture, path.resolve(file))
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Unsafe temp test path')
  return file
}
const project = Module.createRequire(path.join(process.cwd(), 'package.json'))
const ownerPath = project.resolve('electron-winstaller/lib/temp-utils.js')
const ownerRequire = Module.createRequire(ownerPath)
const tempEntry = ownerRequire.resolve('temp')
const fault = Object.assign(new Error('instrumented cleanup failure'), { code: 'EACCES' })
const originalLoad = Module._load
if (mode.startsWith('fault-')) {
  // Instrument only the remover boundary; this is not an OS permission/retry test.
  Module._load = function (request, parent, isMain) {
    const loaded = originalLoad(request, parent, isMain)
    if (request === 'rimraf' && parent?.filename.startsWith(path.dirname(tempEntry) + path.sep)) {
      return { ...loaded, native: () => Promise.reject(fault), rimrafSync: () => { throw fault } }
    }
    return loaded
  }
}
const temp = ownerRequire('temp')
Module._load = originalLoad
const write = value => fs.writeFileSync(resultFile, JSON.stringify(value))
const errorData = error => ({ received: error instanceof Error, code: error.code, message: error.message })
const captureError = async action => { try { await action(); return null } catch (error) { return errorData(error) } }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(condition) {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > 5000) throw Error('Test helper readiness timed out')
    await pause(10)
  }
}
async function main() {
  const data = {}
  if (mode === 'disabled') {
    data.chainable = temp.track(false) === temp
    const name = safe(temp.path({ dir: fixture, prefix: 'path-only-' }))
    data.pathCreated = fs.existsSync(name)
    const file = temp.openSync({ dir: fixture, prefix: 'untracked-' })
    safe(file.path); fs.closeSync(file.fd)
    data.syncResult = temp.cleanupSync()
    data.promiseError = await captureError(() => temp.cleanup())
    data.untrackedPath = file.path
    write(data); return
  }
  if (mode === 'creation-failure') {
    const blocked = safe(path.join(fixture, 'regular-file-parent'))
    fs.writeFileSync(blocked, 'keep')
    const opts = { dir: blocked, prefix: 'cannot-create-' }
    data.errors = []
    for (const method of ['mkdir', 'open']) {
      data.errors.push(await captureError(() => new Promise((resolve, reject) => temp[method](opts, error => error ? reject(error) : resolve()))))
      data.errors.push(await captureError(() => temp[method](opts)))
      data.errors.push(await captureError(() => temp[method + 'Sync'](opts)))
    }
    data.parentPreserved = fs.readFileSync(blocked, 'utf8') === 'keep'
    write(data); return
  }
  if (mode === 'owner-exit') {
    const owner = project(ownerPath)
    const folder = safe(await owner.createTempDir('si-'))
    fs.writeFileSync(path.join(folder, 'owned.txt'), 'installer fixture')
    write({ folder, existsBeforeExit: fs.existsSync(folder) }); return
  }
  temp.track()
  if (mode.startsWith('fault-')) {
    const folder = safe(temp.mkdirSync({ dir: fixture, prefix: 'fault-' }))
    fs.writeFileSync(path.join(folder, 'entry.txt'), 'fixture')
    if (mode === 'fault-exit') { write({ folder }); return }
    data.error = await captureError(() => mode === 'fault-sync' ? temp.cleanupSync() : new Promise((resolve, reject) => temp.cleanup(error => error ? reject(error) : resolve())))
    data.folderStillExists = fs.existsSync(folder)
    temp.track(false)
    write(data); return
  }
  if (mode.startsWith('locked-')) {
    const file = temp.openSync({ dir: fixture, prefix: 'locked-' })
    safe(file.path); fs.closeSync(file.fd)
    const ready = safe(path.join(fixture, 'holder-ready'))
    const start = safe(path.join(fixture, 'holder-start'))
    const release = safe(path.join(fixture, 'holder-release'))
    const done = safe(path.join(fixture, 'holder-done'))
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', process.env.HBS_TEMP_LOCK_CODE], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HBS_LOCK_FILE: file.path, HBS_LOCK_READY: ready, HBS_LOCK_START: start, HBS_LOCK_RELEASE: release, HBS_LOCK_DONE: done, HBS_LOCK_MODE: mode === 'locked-persistent' ? 'persistent' : 'release' },
    })
    let holderError = ''
    holder.stderr.on('data', chunk => { holderError += chunk })
    const holderClosed = once(holder, 'close')
    try {
      await until(() => fs.existsSync(ready) || holder.exitCode !== null)
      if (!fs.existsSync(ready)) throw Error('Lock helper failed: ' + holderError)
      try { fs.closeSync(fs.openSync(file.path, 'r')); data.lockedBeforeCleanup = false } catch { data.lockedBeforeCleanup = true }
      fs.writeFileSync(start, 'start')
      const started = Date.now()
      try {
        if (mode === 'locked-sync') data.counts = temp.cleanupSync()
        else if (mode === 'locked-persistent') data.counts = await new Promise((resolve, reject) => temp.cleanup((error, counts) => error ? reject(error) : resolve(counts)))
        else data.counts = await temp.cleanup()
      } catch (error) { data.error = errorData(error) }
      data.elapsedMilliseconds = Date.now() - started
      data.removed = !fs.existsSync(file.path)
      data.holderReleasedAtReturn = fs.existsSync(done)
    } finally {
      temp.track(false)
      fs.writeFileSync(release, 'release')
      await until(() => holder.exitCode !== null)
      const [code] = await holderClosed
      data.holderExit = code
      if (code !== 0) throw Error('Lock helper exit failed: ' + holderError)
    }
    write(data); return
  }
  const opts = { dir: fixture, prefix: '中文 [ab] {x,y} ' }
  async function create(method) {
    if (mode === 'callback') return new Promise((resolve, reject) => {
      data[method + 'ReturnType'] = typeof temp[method](opts, (error, value) => error ? reject(error) : resolve(value))
    })
    if (mode === 'promise') {
      const value = temp[method](opts)
      data[method + 'ReturnsPromise'] = typeof value?.then === 'function'
      return value
    }
    return temp[method + 'Sync'](opts)
  }
  const folder = safe(await create('mkdir'))
  const file = await create('open')
  safe(file.path); fs.closeSync(file.fd)
  const readonly = safe(path.join(folder, 'nested', 'readonly.txt'))
  fs.mkdirSync(path.dirname(readonly))
  fs.writeFileSync(readonly, 'recursive readonly fixture'); fs.chmodSync(readonly, 0o444)
  data.readonlyCreated = (fs.statSync(readonly).mode & 0o222) === 0
  const target = safe(path.join(fixture, 'junction-target'))
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'keep.txt'), 'keep')
  const link = safe(path.join(folder, 'link'))
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  safe(fs.realpathSync(link))
  const stream = temp.createWriteStream(opts)
  safe(stream.path)
  const closed = once(stream, 'close')
  stream.end('stream fixture')
  await closed
  data.streamContent = fs.readFileSync(stream.path, 'utf8')
  const missing = temp.openSync({ dir: fixture, prefix: 'missing-regular-' })
  safe(missing.path); fs.closeSync(missing.fd); fs.unlinkSync(missing.path)
  const magic = temp.openSync({ dir: fixture, prefix: 'missing [ab] ' })
  safe(magic.path); fs.closeSync(magic.fd); fs.unlinkSync(magic.path)
  const neighbor = safe(magic.path.replace('[ab]', 'a'))
  fs.writeFileSync(neighbor, 'not tracked')
  if (mode === 'callback') {
    data.counts = await new Promise((resolve, reject) => {
      data.cleanupReturnType = typeof temp.cleanup((error, counts) => error ? reject(error) : resolve(counts))
    })
  } else if (mode === 'promise') {
    const pending = temp.cleanup()
    data.cleanupReturnsPromise = typeof pending?.then === 'function'
    data.counts = await pending
  } else data.counts = temp.cleanupSync()
  data.removed = !fs.existsSync(folder) && !fs.existsSync(file.path) && !fs.existsSync(stream.path)
  data.neighborPreserved = fs.readFileSync(neighbor, 'utf8') === 'not tracked'
  data.junctionTargetPreserved = fs.readFileSync(path.join(target, 'keep.txt'), 'utf8') === 'keep'
  data.idempotent = temp.cleanupSync()
  write(data)
}
main().catch(error => { process.stderr.write(error.stack); process.exitCode = 1 })
`

  let artifactRoot
  let directory

  beforeEach(() => {
    ;({ root: artifactRoot, directory } = createArtifactDir('dependency-temp', 'run-'))
  })

  afterEach(async () => {
    await cleanupArtifactDir(artifactRoot, directory, { maxRetries: 6, retryDelay: 100 })
  })

  async function runWorker(mode) {
    const worker = spawn(process.execPath, ['-e', workerSource], {
      cwd: repositoryRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TEMP: directory, TMP: directory, HBS_TEMP_FIXTURE: directory, HBS_TEMP_MODE: mode, HBS_TEMP_LOCK_CODE: Buffer.from(lockSource, 'utf16le').toString('base64') },
    })
    let stderr = ''
    worker.stderr.on('data', (chunk) => { stderr += chunk })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(worker.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else worker.kill('SIGKILL')
    }, 10_000)
    try {
      const exitCode = await new Promise((resolve, reject) => { worker.once('error', reject); worker.once('close', resolve) })
      if (timedOut) throw Error('Temp worker timed out: ' + stderr)
      const output = path.join(directory, 'result.json')
      return { exitCode, stderr, result: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : undefined }
    } finally { clearTimeout(timeout) }
  }

  it.each(['callback', 'promise', 'sync'])('preserves %s creation, tracking and literal-path cleanup', async (mode) => {
    const { exitCode, stderr, result } = await runWorker(mode)
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(result).toMatchObject({ counts: { files: 4, dirs: 1 }, idempotent: { files: 0, dirs: 0 }, removed: true, neighborPreserved: true, junctionTargetPreserved: true, readonlyCreated: true, streamContent: 'stream fixture' })
    if (mode === 'callback') expect(result).toMatchObject({ mkdirReturnType: 'undefined', openReturnType: 'undefined', cleanupReturnType: 'undefined' })
    if (mode === 'promise') expect(result).toMatchObject({ mkdirReturnsPromise: true, openReturnsPromise: true, cleanupReturnsPromise: true })
  })

  it('preserves path-only generation and disabled tracking', async () => {
    const { exitCode, result } = await runWorker('disabled')
    expect(exitCode).toBe(0)
    expect(result).toMatchObject({ chainable: true, pathCreated: false, syncResult: false, promiseError: { received: true, message: 'not tracking' } })
    expect(fs.existsSync(result.untrackedPath)).toBe(true)
  })

  it('preserves filesystem creation failures through callback, Promise and sync APIs', async () => {
    const { exitCode, result } = await runWorker('creation-failure')
    expect(exitCode).toBe(0)
    expect(result.parentPreserved).toBe(true)
    expect(result.errors).toHaveLength(6)
    expect(result.errors.every((error) => error?.received && typeof error.code === 'string')).toBe(true)
  })

  it('cleans a directory created by the real winstaller owner on process exit', async () => {
    const { exitCode, stderr, result } = await runWorker('owner-exit')
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(result.existsBeforeExit).toBe(true)
    expect(fs.existsSync(result.folder)).toBe(false)
  })

  it.each(['callback', 'sync'])('propagates an instrumented remover failure through %s cleanup', async (mode) => {
    const { exitCode, result } = await runWorker('fault-' + mode)
    expect(exitCode).toBe(0)
    expect(result).toMatchObject({ error: { received: true, code: 'EACCES', message: 'instrumented cleanup failure' }, folderStillExists: true })
  })

  it('does not suppress an instrumented cleanup failure during process exit', async () => {
    const { exitCode, stderr, result } = await runWorker('fault-exit')
    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Fail to clean temporary files on exit')
    expect(stderr).toContain('EACCES')
    expect(fs.existsSync(result.folder)).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')('retries async cleanup until a real 500ms Windows file lock releases', async () => {
    const { exitCode, stderr, result } = await runWorker('locked-release')
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(result).toMatchObject({ lockedBeforeCleanup: true, removed: true, counts: { files: 1, dirs: 0 }, holderExit: 0 })
    expect(result.error).toBeUndefined()
  }, 15_000)

  it.skipIf(process.platform !== 'win32')('reports a persistent real Windows lock as failed callback cleanup', async () => {
    const { exitCode, stderr, result } = await runWorker('locked-persistent')
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(result).toMatchObject({ lockedBeforeCleanup: true, removed: false, holderExit: 0 })
    expect(['EBUSY', 'EPERM', 'EACCES']).toContain(result.error?.code)
    expect(result.counts).toBeUndefined()
  }, 15_000)

  it.skipIf(process.platform !== 'win32')('keeps sync cleanup failure visible without waiting out a short Windows lock', async () => {
    const { exitCode, stderr, result } = await runWorker('locked-sync')
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    expect(result).toMatchObject({ lockedBeforeCleanup: true, removed: false, holderReleasedAtReturn: false, holderExit: 0 })
    expect(['EBUSY', 'EPERM', 'EACCES']).toContain(result.error?.code)
    expect(result.counts).toBeUndefined()
  }, 15_000)
})
