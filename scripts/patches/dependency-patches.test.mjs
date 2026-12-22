// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const repositoryRoot = path.resolve(import.meta.dirname, '../..')
const sha256 = (source) => createHash('sha256').update(source).digest('hex')

function createPatchFixtureDir(scope) {
  const root = path.join(repositoryRoot, '.tmp/test-artifacts', scope)
  fs.mkdirSync(root, { recursive: true })
  return { root, directory: fs.mkdtempSync(path.join(root, 'fixture-')) }
}

async function cleanupPatchFixtureDir(root, directory) {
  const relative = path.relative(root, directory)
  if (relative.startsWith('..') || path.isAbsolute(relative) || !relative) {
    throw new Error('Invalid test fixture cleanup path')
  }
  await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
}

function runPatchScript(directory, scriptName) {
  const scripts = path.join(directory, 'scripts', 'patches')
  fs.mkdirSync(scripts, { recursive: true })
  const script = path.join(scripts, scriptName)
  fs.copyFileSync(path.join(repositoryRoot, 'scripts/patches', scriptName), script)
  return spawnSync(process.execPath, [script], {
    cwd: directory,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  })
}

describe('Electron downloaded update metadata', () => {
  it('only reuses a matching file and still checks the persisted download on restart', async () => {
    const { root, directory } = createPatchFixtureDir('update-info-equal')
    const { DownloadedUpdateHelper } = require('electron-updater/out/DownloadedUpdateHelper.js')
    const consumer = createRequire(require.resolve('electron-updater'))
    expect(consumer('lodash.isequal')).toBe(require('../compat/update-info-equal'))
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    try {
      const helper = new DownloadedUpdateHelper(directory)
      const name = 'fixture.exe'
      const file = path.join(helper.cacheDirForPendingUpdate, name)
      const payload = Buffer.from('offline update fixture')
      const hash = createHash('sha512').update(payload).digest('base64')
      const info = { sha512: hash, size: payload.length, url: name }
      const version = { version: '1.0.2', files: [info] }
      fs.mkdirSync(helper.cacheDirForPendingUpdate)
      fs.writeFileSync(file, payload)
      await helper.setDownloadedFile(file, null, version, { info }, name, true)
      const check = (v, metadata) => helper.validateDownloadedPath(file, v, { info: metadata }, log)
      expect(await check(JSON.parse(JSON.stringify(version)), { ...info })).toBe(file)
      expect(await check({ ...version, version: '1.0.3' }, info)).toBeNull()
      expect(await check(version, { ...info, sha512: 'other' })).toBeNull()
      const reload = () => new DownloadedUpdateHelper(directory).validateDownloadedPath(file, version, { info }, log)
      expect(await reload()).toBe(file)
      fs.writeFileSync(file, 'changed')
      expect(await reload()).toBeNull()
      expect(await check(version, info)).toBeNull()
    } finally { await cleanupPatchFixtureDir(root, directory) }
  })
})

describe('Electron lazy promise compatibility', () => {
  it('resolves the local implementation for the updater, builder and publication tools', () => {
    const local = require('../compat/lazy')
    for (const name of ['electron-updater', 'electron-builder', 'app-builder-lib', 'electron-publish']) {
      const consumer = createRequire(require.resolve(name))
      expect(consumer('lazy-val')).toBe(local)
    }
  })

  it('defers creation, shares pending and failed requests, and accepts replacement values', async () => {
    const { Lazy } = require('../compat/lazy')
    let started = 0
    const request = new Lazy(async () => {
      started++
      throw new Error('unavailable')
    })
    expect(request.hasValue).toBe(false)
    expect(started).toBe(0)
    const pending = request.value
    expect(request.hasValue).toBe(true)
    expect(request.value).toBe(pending)
    await expect(pending).rejects.toThrow('unavailable')
    expect(request.value).toBe(pending)
    const replacement = Promise.resolve('ready')
    request.value = replacement
    expect(request.value).toBe(replacement)
    expect(started).toBe(1)
  })

  it('does not run a creator when a caller supplies the first value', async () => {
    const { Lazy } = require('../compat/lazy')
    const value = new Lazy(() => { throw new Error('unexpected creation') })
    value.value = Promise.resolve(null)
    expect(value.hasValue).toBe(true)
    await expect(value.value).resolves.toBeNull()
  })
})

describe('GitHub application release selection', () => {
  const providerFile = require.resolve('electron-updater/out/providers/GitHubProvider.js')
  const { GitHubProvider } = require(providerFile)
  const semver = createRequire(providerFile)('semver')
  const office = 'office-runtime-27.2.0.0-hbs.3'

  function client(currentVersion, allowPrerelease, tags) {
    const requests = []
    const executor = {
      async request({ path: url }) {
        requests.push(url)
        if (url.endsWith('/releases.atom')) {
          return '<feed>' + tags.map(tag =>
            `<entry><title>${tag}</title><link href="https://github.com/example/HBS/releases/tag/${tag}"/></entry>`,
          ).join('') + '</feed>'
        }
        if (url.endsWith('/releases/latest')) return JSON.stringify({ tag_name: 'v1.1.0' })
        return 'version: 1.1.0\n'
      },
    }
    const provider = new GitHubProvider({ provider: 'github', owner: 'example', repo: 'HBS' }, {
      currentVersion: semver.parse(currentVersion), allowPrerelease, fullChangelog: false,
    }, { executor, platform: 'win32' })
    return { provider, requests }
  }

  it.each([
    ['1.0.0', false, 'v1.1.0', 'latest.yml'],
    ['1.0.0', true, 'v1.2.0-nightly.20261217', 'nightly.yml'],
    ['1.0.0-beta.1', true, 'v1.2.0-beta.1', 'beta.yml'],
    ['1.0.0-nightly.20261216', true, 'v1.2.0-nightly.20261217', 'nightly.yml'],
  ])('selects app metadata for %s with prereleases=%s', async (version, optedIn, tag, file) => {
    const { provider, requests } = client(version, optedIn, [office, 'v1.2.0-nightly.20261217', 'v1.2.0-beta.1', 'v1.1.0'])
    await expect(provider.getLatestVersion()).resolves.toMatchObject({ tag, releaseName: tag })
    expect(requests.filter(url => url.includes('/download/'))).toEqual([`/example/HBS/releases/download/${tag}/${file}`])
  })

  it('makes no metadata request when only component releases exist', async () => {
    const { provider, requests } = client('1.0.0', true, [office])
    await expect(provider.getLatestVersion()).rejects.toMatchObject({ code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' })
    expect(requests).toEqual(['/example/HBS/releases.atom'])
  })

  it('accepts an installed patch repeatedly and refuses unknown provider content or versions', async () => {
    const { root, directory } = createPatchFixtureDir('patch-github-updates')
    try {
      const pkg = path.join(directory, 'node_modules/electron-updater')
      const file = path.join(pkg, 'out/providers/GitHubProvider.js')
      const run = () => runPatchScript(directory, 'patch-github-updates.cjs')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '6.8.11' }))
      fs.copyFileSync(providerFile, file)
      expect(run().status).toBe(0)
      const patched = fs.readFileSync(file, 'utf8')
      expect(run().status).toBe(0)
      expect(fs.readFileSync(file, 'utf8')).toBe(patched)
      fs.writeFileSync(file, 'unknown')
      expect(run().stderr).toContain('Unexpected GitHubProvider.js content')
      expect(fs.readFileSync(file, 'utf8')).toBe('unknown')
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '6.8.12' }))
      expect(run().stderr).toContain('Expected electron-updater 6.8.11')
    } finally {
      await cleanupPatchFixtureDir(root, directory)
    }
  })
})

describe('packaging type installation patch', () => {
  const original = 'import type { FilesystemEntry } from "@electron/asar/lib/filesystem";\n'
    + 'export declare function checkFileInArchive(asarFile: string, relativeFile: string, messagePrefix: string): Promise<FilesystemEntry>;\n'
  const patched = 'import type * as asar from "@electron/asar";\n'
    + 'type FilesystemEntry = ReturnType<typeof asar.statFile>;\n'
    + 'export declare function checkFileInArchive(asarFile: string, relativeFile: string, messagePrefix: string): Promise<FilesystemEntry>;\n'
  let artifactRoot
  let directory

  beforeEach(() => {
    ;({ root: artifactRoot, directory } = createPatchFixtureDir('patch-packaging-types'))
  })

  afterEach(async () => {
    await cleanupPatchFixtureDir(artifactRoot, directory)
  })

  function prepare(content = original, version = '26.18.0') {
    const builder = path.join(directory, 'node_modules/app-builder-lib')
    fs.mkdirSync(path.join(builder, 'out/asar'), { recursive: true })
    fs.writeFileSync(path.join(builder, 'package.json'), JSON.stringify({ name: 'app-builder-lib', version }))
    const declaration = path.join(builder, 'out/asar/asarFileChecker.d.ts')
    fs.writeFileSync(declaration, content)
    const runtime = path.join(builder, 'out/asar/asarFileChecker.js')
    fs.copyFileSync(path.join(repositoryRoot, 'node_modules/app-builder-lib/out/asar/asarFileChecker.js'), runtime)
    return { declaration, runtime }
  }

  const runPatch = () => runPatchScript(directory, 'patch-packaging-types.cjs')

  it('replaces the known declaration without changing its asynchronous runtime', () => {
    const { declaration, runtime } = prepare()
    const before = fs.readFileSync(runtime)
    expect(runPatch().status).toBe(0)
    expect(fs.readFileSync(declaration, 'utf8')).toBe(patched)
    expect(fs.readFileSync(runtime)).toEqual(before)
  })

  it('accepts the exact patched declaration on repeated installation', () => {
    const { declaration } = prepare(patched)
    const modified = fs.statSync(declaration).mtimeMs
    expect(runPatch().status).toBe(0)
    expect(runPatch().status).toBe(0)
    expect(fs.readFileSync(declaration, 'utf8')).toBe(patched)
    expect(fs.statSync(declaration).mtimeMs).toBe(modified)
  })

  it('retains unknown declarations and explains why installation failed', () => {
    const content = original.replace('Promise<FilesystemEntry>', 'FilesystemEntry')
    const { declaration } = prepare(content)
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected asarFileChecker.d.ts content')
    expect(fs.readFileSync(declaration, 'utf8')).toBe(content)
  })

  it('requires review when the builder version changes', () => {
    const { declaration } = prepare(original, '26.18.1')
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Expected app-builder-lib 26.18.0, found 26.18.1')
    expect(fs.readFileSync(declaration, 'utf8')).toBe(original)
  })

  it('allows production installs that omit development dependencies', () => {
    const result = runPatch()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('app-builder-lib is not installed; skipping')
    expect(fs.existsSync(path.join(directory, 'node_modules'))).toBe(false)
  })
})

describe('installed packaging declaration', () => {
  it.each(['NodeNext', 'Bundler'])('preserves the ASAR 4 union type with strict %s resolution', (mode) => {
    const builder = path.join(repositoryRoot, 'node_modules/app-builder-lib')
    const declaration = path.join(builder, 'out/asar/asarFileChecker.d.ts')
    const builderRequire = createRequire(declaration)
    const asarDirectory = path.dirname(path.dirname(builderRequire.resolve('@electron/asar')))
    expect(JSON.parse(fs.readFileSync(path.join(asarDirectory, 'package.json'), 'utf8')).version).toBe('4.3.1')

    // A virtual consumer beside the real checker resolves the same installed ASAR.
    const consumer = path.join(path.dirname(declaration), '.hbs-packaging-type-test.mts')
    const source = `import type * as asar from '@electron/asar';
import { checkFileInArchive } from './asarFileChecker.js';
type Assert<T extends true> = T;
type Result = Awaited<ReturnType<typeof checkFileInArchive>>;
type Public = ReturnType<typeof asar.statFile>;
type ToPublic = Assert<Result extends Public ? true : false>;
type FromPublic = Assert<Public extends Result ? true : false>;
async function inspect() {
  const pending: Promise<Public> = checkFileInArchive('app.asar', 'main.js', 'app');
  const result = await pending;
  if ('size' in result) { const size: number = result.size; const integrity: string = result.integrity.hash; }
  if ('files' in result) { const child: Result | undefined = result.files['main.js']; }
  if ('link' in result) { const link: string = result.link; }
  const checked = await checkFileInArchive('app.asar', 'main.js', 'app');
  // @ts-expect-error A filesystem entry must retain its actual properties.
  checked.thisPropertyDoesNotExist;
  // @ts-expect-error Arbitrary objects are not filesystem entries.
  const invalid: Result = { unknown: true };
}
export { inspect };
`
    const options = {
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      target: ts.ScriptTarget.ESNext,
      module: mode === 'NodeNext' ? ts.ModuleKind.NodeNext : ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind[mode],
      types: ['node'],
      typeRoots: [path.join(repositoryRoot, 'node_modules/@types')],
    }
    const host = ts.createCompilerHost(options)
    const normalize = (filename) => path.resolve(filename).replaceAll('\\', '/').toLowerCase()
    const isConsumer = (filename) => normalize(filename) === normalize(consumer)
    const asarPrefix = normalize(asarDirectory) + '/'
    const isOtherAsar = (filename) => {
      const normalized = normalize(filename)
      return normalized.includes('/node_modules/@electron/asar/') && !normalized.startsWith(asarPrefix)
    }
    const fileExists = host.fileExists.bind(host)
    const readFile = host.readFile.bind(host)
    const getSourceFile = host.getSourceFile.bind(host)
    host.fileExists = (filename) => isConsumer(filename) || !isOtherAsar(filename) && fileExists(filename)
    host.readFile = (filename) => isConsumer(filename) ? source : isOtherAsar(filename) ? undefined : readFile(filename)
    host.getSourceFile = (filename, languageVersion, ...args) => isConsumer(filename)
      ? ts.createSourceFile(filename, source, languageVersion, true)
      : isOtherAsar(filename) ? undefined : getSourceFile(filename, languageVersion, ...args)

    const program = ts.createProgram([consumer], options, host)
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
    expect(diagnostics).toEqual([])
    expect(ts.resolveModuleName('@electron/asar/lib/filesystem', declaration, options, host).resolvedModule).toBeUndefined()
  })
})

describe('universal compatibility installation patch', () => {
  const originalEntryHash = '56e53746d2214e712115e39d31a5187488c20743eaa7e3b8a69141ad311bfb16'
  const patchedEntryHash = '6026e2d246f0a37b868b04ab5690ce335909b5f0f34d22ba1b70029729642f6e'
  const originalHash = '8f26d82c2b9931c5319de1cb49d8922c89e9023b8e3fc746e47d33f146fd6ec0'
  const patchedHash = 'b980cae0fbbfc3fac9f349985a1f0eb33b370131e88f45eeb52841102f58e8a1'
  const directoryGuard = "        const directory1 = files1.get(relFile) === null;\n"
    + "        const directory2 = files2.get(relFile) === null;\n"
    + '        if (directory1 || directory2) {\n'
    + "            results.push({ state: directory1 === directory2 ? 'equal' : 'distinct', name1: name, relativePath });\n"
    + '            continue;\n'
    + '        }\n'
  let artifactRoot
  let directory

  beforeEach(() => {
    ;({ root: artifactRoot, directory } = createPatchFixtureDir('patch-universal-compat'))
  })

  afterEach(async () => {
    await cleanupPatchFixtureDir(artifactRoot, directory)
  })

  function pristineHelper() {
    // Recover the published fixture from the installed package, whether postinstall
    // has already patched it or scripts were intentionally skipped during install.
    const filename = path.join(repositoryRoot, 'node_modules/@electron/universal/dist/file-utils.js')
    let source = fs.readFileSync(filename, 'utf8')
    if (sha256(source) === patchedHash) {
      source = source
        .replace("import { minimatch } from 'minimatch';\n", '')
        .replace('return minimatch(filePath, pattern, { matchBase: true });', "return path.matchesGlob(pattern.includes('/') ? filePath : path.basename(filePath), pattern);")
        .replace('                entries.set(relPath, null);\n', '')
        .replace(directoryGuard, '')
    }
    expect(sha256(source)).toBe(originalHash)
    return source
  }

  function prepare(source = pristineHelper(), version = '3.0.6') {
    const owner = path.join(directory, 'node_modules/@electron/universal')
    fs.mkdirSync(path.join(owner, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(owner, 'package.json'), JSON.stringify({ name: '@electron/universal', version }))
    const helper = path.join(owner, 'dist/file-utils.js')
    fs.writeFileSync(helper, source)
    const entry = path.join(owner, 'dist/index.js')
    const original = fs.readFileSync(path.join(repositoryRoot, 'node_modules/@electron/universal/dist/index.js'), 'utf8')
      .replace("import * as plist from 'plist';", "import plist from 'plist';")
      .replace("import { isDeepStrictEqual, promisify } from 'node:util';", "import { promisify } from 'node:util';")
      .replace('!isDeepStrictEqual(x64Plist, arm64Plist)', 'JSON.stringify(x64Plist) !== JSON.stringify(arm64Plist)')
    expect(sha256(original)).toBe(originalEntryHash)
    fs.writeFileSync(entry, original)
    return { helper, entry }
  }

  const runPatch = () => runPatchScript(directory, 'patch-universal-compat.cjs')

  it('patches both files, including installs with only the earlier helper patch', () => {
    const { helper, entry } = prepare()
    const entryBefore = fs.readFileSync(entry)
    expect(runPatch().status).toBe(0)
    expect(sha256(fs.readFileSync(helper))).toBe(patchedHash)
    expect(sha256(fs.readFileSync(entry))).toBe(patchedEntryHash)
    fs.writeFileSync(entry, entryBefore)
    expect(runPatch().status).toBe(0)
    expect(sha256(fs.readFileSync(entry))).toBe(patchedEntryHash)
  })

  it('rejects an unknown entry before writing either file', () => {
    const { helper, entry } = prepare()
    fs.appendFileSync(entry, '\n// local change\n')
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected index.js content')
    expect(sha256(fs.readFileSync(helper))).toBe(originalHash)
    expect(fs.readFileSync(entry, 'utf8')).toContain('local change')
  })

  it('accepts repeated installation without rewriting the patched helper', () => {
    const { helper, entry } = prepare()
    expect(runPatch().status).toBe(0)
    const modified = fs.statSync(helper).mtimeMs
    const entryModified = fs.statSync(entry).mtimeMs
    expect(runPatch().status).toBe(0)
    expect(runPatch().status).toBe(0)
    expect(sha256(fs.readFileSync(helper))).toBe(patchedHash)
    expect(fs.statSync(helper).mtimeMs).toBe(modified)
    expect(fs.statSync(entry).mtimeMs).toBe(entryModified)
  })

  it('preserves unknown helper content and explains why installation failed', () => {
    const source = pristineHelper() + '\n// An unrecognized local change.\n'
    const { helper } = prepare(source)
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected file-utils.js content')
    expect(fs.readFileSync(helper, 'utf8')).toBe(source)
  })

  it('requires review when the universal version changes', () => {
    const source = pristineHelper()
    const { helper } = prepare(source, '3.0.7')
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Expected @electron/universal 3.0.6, found 3.0.7')
    expect(fs.readFileSync(helper, 'utf8')).toBe(source)
  })

  it('allows production installs that omit development dependencies', () => {
    const result = runPatch()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('@electron/universal is not installed; skipping')
    expect(fs.existsSync(path.join(directory, 'node_modules'))).toBe(false)
  })
})

describe('temp compatibility installation patch', () => {
  const originalHash = 'ab00e9972ccbd639a4558519f40ad6839cb2c616b3da6cb9c12dea2828c6c9c9'
  const patchedHash = '1bec6b206617b05b91d5008081ba7781a4553001e5c8b275b54b65095f00163c'
  const importBridge = "const { native: remove, rimrafSync: removeSync } = require('rimraf');\n"
    + 'let rimraf = function(target, legacyOptions, callback) {\n'
    + '  remove(target, { glob: false, maxRetries: legacyOptions.maxBusyTries, retryDelay: 100 })\n'
    + '    .then(() => callback(null), callback);\n'
    + '};'
  const syncBridge = 'const rimrafSync = (target, legacyOptions) => removeSync(target, { glob: false, maxRetries: legacyOptions.maxBusyTries });'
  let artifactRoot
  let directory

  beforeEach(() => {
    ;({ root: artifactRoot, directory } = createPatchFixtureDir('patch-temp-compat'))
  })

  afterEach(async () => {
    await cleanupPatchFixtureDir(artifactRoot, directory)
  })

  function pristineImplementation() {
    // Use the installed published package as a fixture, including when postinstall
    // has already applied the known adapter. No prior audit artifacts are needed.
    const filename = path.join(repositoryRoot, 'node_modules/temp/lib/temp.js')
    let source = fs.readFileSync(filename, 'utf8')
    if (sha256(source) === patchedHash) {
      source = source
        .replace(importBridge, "let rimraf     = require('rimraf');")
        .replace(syncBridge, 'const rimrafSync = rimraf.sync;')
    }
    expect(sha256(source)).toBe(originalHash)
    return source
  }

  function writeRimraf(owner, version) {
    fs.mkdirSync(owner, { recursive: true })
    fs.writeFileSync(path.join(owner, 'package.json'), JSON.stringify({ name: 'rimraf', version }))
  }

  function prepare(source = pristineImplementation(), version = '0.9.4') {
    const owner = path.join(directory, 'node_modules/temp')
    fs.mkdirSync(path.join(owner, 'lib'), { recursive: true })
    const manifest = path.join(owner, 'package.json')
    fs.writeFileSync(manifest, JSON.stringify({ name: 'temp', version }))
    const implementation = path.join(owner, 'lib/temp.js')
    fs.writeFileSync(implementation, source)
    writeRimraf(path.join(directory, 'node_modules/rimraf'), '6.1.3')
    return { owner, manifest, implementation }
  }

  const runPatch = () => runPatchScript(directory, 'patch-temp-compat.cjs')

  it('patches the rimraf bridge while preserving creation, tracking and cleanup queues', () => {
    const source = pristineImplementation()
    const { manifest, implementation } = prepare(source)
    const manifestBefore = fs.readFileSync(manifest)
    expect(runPatch().status).toBe(0)
    const patched = fs.readFileSync(implementation, 'utf8')
    expect(sha256(patched)).toBe(patchedHash)
    expect(patched.slice(patched.indexOf('//== helpers'))).toBe(source.slice(source.indexOf('//== helpers')))
    expect(fs.readFileSync(manifest)).toEqual(manifestBefore)
  })

  it('accepts repeated installation without rewriting the patched implementation', () => {
    const { implementation } = prepare()
    expect(runPatch().status).toBe(0)
    const modified = fs.statSync(implementation).mtimeMs
    expect(runPatch().status).toBe(0)
    expect(runPatch().status).toBe(0)
    expect(sha256(fs.readFileSync(implementation))).toBe(patchedHash)
    expect(fs.statSync(implementation).mtimeMs).toBe(modified)
  })

  it('preserves unknown implementation content and explains why installation failed', () => {
    const source = pristineImplementation() + '\n// An unrecognized local change.\n'
    const { implementation } = prepare(source)
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Unexpected temp.js content')
    expect(fs.readFileSync(implementation, 'utf8')).toBe(source)
  })

  it('requires review when the temp version changes', () => {
    const source = pristineImplementation()
    const { implementation } = prepare(source, '0.9.5')
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Expected temp 0.9.4, found 0.9.5')
    expect(fs.readFileSync(implementation, 'utf8')).toBe(source)
  })

  it('checks the rimraf selected by temp rather than an unrelated hoisted version', () => {
    const source = pristineImplementation()
    const { owner, implementation } = prepare(source)
    writeRimraf(path.join(owner, 'node_modules/rimraf'), '6.1.2')
    const result = runPatch()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Expected temp's rimraf 6.1.3, found 6.1.2")
    expect(fs.readFileSync(implementation, 'utf8')).toBe(source)
  })

  it('allows production installs that omit development dependencies', () => {
    const result = runPatch()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('temp is not installed; skipping')
    expect(fs.existsSync(path.join(directory, 'node_modules'))).toBe(false)
  })
})
