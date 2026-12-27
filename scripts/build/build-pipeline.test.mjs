// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createServer, resolveConfig } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { buildKitWorker } from '../../plugins/office/collabora/build-kit.mjs'
import { compare, measure, workload } from '../benchmarks/perf-report.mjs'
import { resolveBuildMetadata } from './build-metadata.mts'
import { windowsDevelopmentPort } from './development-port.mts'
import { cleanPreviousElectronChunks, developmentWatchIgnored } from './development-watch.mts'

const require = createRequire(import.meta.url)
const directory = path.dirname(fileURLToPath(import.meta.url))
const repositoryRoot = path.resolve(directory, '../..')
const artifactRoot = path.resolve(repositoryRoot, '.tmp/test-artifacts')
const { ensureElectronDevIcon } = require('./ensure-electron-dev-icon.cjs')
const { electronNodeEnvironment } = require('../run-vitest.cjs')

describe('Windows build inputs', () => {
  const workflow = name => parse(fs.readFileSync(path.join(repositoryRoot, '.github/workflows', name + '.yml'), 'utf8'))
  const nativeAction = './.github/actions/windows-native-runtime'

  it('only packages on dispatch and shares the native preparation step with verification', () => {
    const release = workflow('release')
    expect(Object.keys(release.on)).toEqual(['workflow_dispatch'])
    expect(release.on.workflow_dispatch.inputs.publish_to_github.default).toBe(false)
    for (const job of [workflow('verify').jobs['windows-runtime'], release.jobs['release-windows']]) {
      expect(job.steps.filter(step => step.uses === nativeAction)).toHaveLength(1)
    }
  })

  it('checks each restored native bundle before main saves it under its own source fingerprint', () => {
    const { steps } = parse(fs.readFileSync(path.join(repositoryRoot, nativeAction, 'action.yml'), 'utf8')).runs
    const check = steps.findIndex(step => step.run === 'npm run ensure:native-runtime')
    expect(steps[check]?.if).toBeUndefined()
    const result = spawnSync(process.execPath, ['scripts/build/ensure-native-runtime.cjs', '--cache-keys'], {
      cwd: repositoryRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(result.status, result.stderr).toBe(0)
    const keys = Object.fromEntries(result.stdout.trim().split(/\r?\n/u).map(line => line.split('=')))
    for (const [id, fingerprint] of Object.entries({
      broker: require('./ensure-native-runtime.cjs').computeNativeRuntimeSourceFingerprint(),
      desktop: require('./build-computer-use-sidecar.cjs').computeComputerUseSidecarSourceFingerprint(),
      bergamot: require('./build-bergamot-sidecar.cjs').computeBergamotSidecarSourceFingerprint(),
    })) {
      expect(keys[id].endsWith(`-${id}-${fingerprint}`)).toBe(true)
      const restore = steps.find(step => step.id === id)
      expect(restore.with.key).toBe('${{ steps.keys.outputs.' + id + ' }}')
      expect(restore.with['restore-keys']).toBeUndefined()
      expect(steps.indexOf(restore)).toBeLessThan(check)
      const save = steps.find(step => step.uses?.startsWith('actions/cache/save@') && step.with.key === restore.with.key)
      expect(steps.indexOf(save)).toBeGreaterThan(check)
      expect(save.with.path).toBe(restore.with.path)
      expect(save.if).toContain("github.event_name == 'push'")
      expect(save.if).toContain("github.ref == 'refs/heads/main'")
    }
  })

  it.runIf(process.platform === 'win32' && process.arch === 'x64')('rejects a changed Office header without fetching a replacement', async () => {
    const header = path.join(repositoryRoot, 'third_party/collabora/COKit.hxx')
    const read = fsPromises.readFile
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const files = vi.spyOn(fsPromises, 'readFile').mockImplementation((file, ...args) =>
      file === header ? Promise.resolve(Buffer.from('modified')) : read(file, ...args))
    try {
      await expect(buildKitWorker()).rejects.toThrow('Unexpected COKit header hash')
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      files.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

describe('resolveBuildMetadata', () => {
  it('uses explicit HBS_BUILD_DATE and HBS_BUILD_COMMIT overrides when provided', () => {
    const metadata = resolveBuildMetadata(
      repositoryRoot,
      {
        HBS_BUILD_DATE: '2026-11-20',
        HBS_BUILD_COMMIT: 'A1B2C3D4E5F6',
      },
      new Date('2026-01-02T03:04:05Z'),
    )
    expect(metadata).toEqual({
      buildDate: '2026-11-20',
      commit: 'a1b2c3d',
    })
  })

  it('derives date from SOURCE_DATE_EPOCH or wall clock and reads git HEAD when overrides are absent', () => {
    const metadata = resolveBuildMetadata(
      repositoryRoot,
      {
        SOURCE_DATE_EPOCH: String(Date.UTC(2026, 10, 20) / 1000),
      },
      new Date('2026-01-02T03:04:05Z'),
    )
    expect(metadata.buildDate).toBe('2026-11-20')
    expect(metadata.commit).toMatch(/^[0-9a-f]{7}$/u)
  })
})

describe('Windows Vite development port', () => {
  afterEach(() => vi.restoreAllMocks())

  const resolvePort = async (server = {}) => {
    const config = await resolveConfig({
      configFile: false,
      envFile: false,
      plugins: [windowsDevelopmentPort()],
      server: { host: '127.0.0.1', ...server },
    }, 'serve')
    return config.server.port
  }

  function simulatePorts(errors) {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const listen = vi.fn(function (port, host, onListening) {
      expect(host).toBe('127.0.0.1')
      if (errors[port]) this.emit('error', Object.assign(new Error(errors[port]), { code: errors[port] }))
      else onListening()
    })
    vi.spyOn(net, 'createServer').mockImplementation(() => Object.assign(new EventEmitter(), {
      listen,
      close: (callback) => callback(),
    }))
    return listen
  }

  it.each([
    [{}, 5173],
    [{ 5173: 'EADDRINUSE' }, 5173],
    [{ 5173: 'EACCES' }, 6173],
    [{ 5173: 'EACCES', 6173: 'EACCES' }, 0],
  ])('resolves the default port for %j', async (errors, expected) => {
    simulatePorts(errors)
    expect(await resolvePort()).toBe(expected)
  })

  it('respects explicit ports and strict mode without probing', async () => {
    const listen = simulatePorts({ 5173: 'EACCES' })
    expect(await resolvePort({ port: 5173 })).toBe(5173)
    expect(await resolvePort({ port: 0 })).toBe(0)
    expect(await resolvePort({ strictPort: true })).toBe(5173)
    expect(listen).not.toHaveBeenCalled()
  })

  it('surfaces unrelated listen errors', async () => {
    simulatePorts({ 5173: 'EADDRNOTAVAIL' })
    await expect(resolvePort()).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
  })
})

describe('development file watching', () => {
  it('only retires tagged chunks from stopped Electron dev servers, before the next build', async () => {
    await fsPromises.mkdir(artifactRoot, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(artifactRoot, 'dev-chunks-'))
    if (path.dirname(root) !== artifactRoot) throw new Error('Unexpected fixture path')
    const output = path.join(root, 'dist-electron')
    const executable = path.join(root, 'node_modules/electron/dist/electron.exe')
    const previous = 'hbs-dev-2147483647-chat-runtime-Ab_cd-12.js'
    const live = `hbs-dev-${process.pid}-main-12345678.js`
    const keep = ['main.js', 'preload.js', 'main-12345678.js', 'hbs-dev-123-not-a-chunk.txt']
    const plugin = cleanPreviousElectronChunks(root)
    const config = { server: {}, logger: { warn: vi.fn() } }
    const run = () => plugin.configureServer({ httpServer: {}, config })
    try {
      await fsPromises.mkdir(output)
      await fsPromises.mkdir(path.dirname(executable), { recursive: true })
      await fsPromises.writeFile(executable, 'fixture')
      for (const name of [previous, live, ...keep]) await fsPromises.writeFile(path.join(output, name), '')
      run()
      expect(fs.existsSync(path.join(output, previous))).toBe(true)
      await fsPromises.unlink(path.join(output, live))
      plugin.configureServer({ httpServer: null, config })
      expect(fs.existsSync(path.join(output, previous))).toBe(true)
      if (process.platform === 'win32') {
        const probe = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('Electron is busy'), { code: 'EBUSY' })
        })
        try {
          run()
          expect(probe).toHaveBeenCalledWith(executable, 'r+')
          expect(fs.existsSync(path.join(output, previous))).toBe(true)
          expect(config.logger.warn).toHaveBeenCalledOnce()
          config.logger.warn.mockClear()
        } finally {
          probe.mockRestore()
        }
      }
      run()
      expect(fs.readdirSync(output).sort()).toEqual(keep.sort())
      expect(config.logger.warn).not.toHaveBeenCalled()
      const outside = path.join(root, 'other')
      await fsPromises.rename(output, outside)
      await fsPromises.writeFile(path.join(outside, previous), '')
      await fsPromises.symlink(outside, output, 'junction')
      run()
      expect(fs.existsSync(path.join(outside, previous))).toBe(true)
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true })
    }
  })

  it('watches application sources without traversing generated output, caches or nested worktrees', async () => {
    const base = path.resolve('.tmp/test-artifacts')
    await fsPromises.mkdir(base, { recursive: true })
    const root = await fsPromises.mkdtemp(path.join(base, 'development-watch-'))
    const relative = path.relative(base, root)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unexpected fixture path')
    const sourcePaths = [
      'src/main.js', 'src/features/runtime/state.ts', 'shared/contracts.ts',
      'electron/main.ts', 'packages/frontend-api/src/index.ts',
      '.hongbaoshu/tool-presets/example.json',
    ]
    const generatedPaths = [
      'native/runtime-command-broker/target/debug/deps/output.js',
      '.tmp/nested-project/src/main.js', '.worktrees/other/src/main.js',
      '.claude/worktrees/other/src/main.js', '.codegraph/cache.db',
      'designs/reference/src/main.js',
      'dist-electron/main.js', 'build/native/output.js', 'runtime/state.json',
      '.hongbaoshu/runtime/sessions/output.log', '.hongbaoshu/cache/index.json',
    ]
    let server
    try {
      await fsPromises.writeFile(path.join(root, 'index.html'), '<script type="module" src="/src/main.js"></script>')
      for (const file of [...sourcePaths, ...generatedPaths]) {
        await fsPromises.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fsPromises.writeFile(path.join(root, file), 'export const value = 1\n')
      }
      server = await createServer({
        configFile: false,
        root,
        logLevel: 'silent',
        server: { middlewareMode: true, watch: { ignored: developmentWatchIgnored(root) } },
        optimizeDeps: { noDiscovery: true, include: [] },
      })
      const normalize = (file) => path.resolve(file).replace(/\\/gu, '/')
      const watchedFiles = () => Object.entries(server.watcher.getWatched())
        .flatMap(([dir, entries]) => entries.map((entry) => normalize(path.join(dir, entry))))
      await vi.waitFor(() => {
        for (const file of sourcePaths) expect(watchedFiles()).toContain(normalize(path.join(root, file)))
      })
      for (const file of generatedPaths) expect(watchedFiles()).not.toContain(normalize(path.join(root, file)))

      const changed = new Set()
      server.watcher.on('change', (file) => changed.add(normalize(file)))
      for (const file of sourcePaths) await fsPromises.appendFile(path.join(root, file), '// edited\n')
      await vi.waitFor(() => {
        for (const file of sourcePaths) expect(changed).toContain(normalize(path.join(root, file)))
      })
    } finally {
      await server?.close()
      await fsPromises.rm(root, { recursive: true, force: true })
    }
  })
})

describe('ensure-electron-dev-icon', () => {
  const fixtures = []

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) {
      if (path.dirname(fixture) !== artifactRoot) throw new Error('Unexpected fixture path')
      fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  function makeFixture() {
    fs.mkdirSync(artifactRoot, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactRoot, 'electron-dev-icon-'))
    fixtures.push(root)
    const exePath = path.join(root, 'electron.exe')
    const iconPath = path.join(root, 'icon.ico')
    const stampPath = path.join(root, '.hbs-dev-icon-stamp.json')
    fs.writeFileSync(exePath, Buffer.from('ORIGINAL-EXE'))
    fs.writeFileSync(iconPath, Buffer.from('HBS-ICO-V1'))
    return { root, exePath, iconPath, stampPath }
  }

  function createFakeResedit() {
    const replaceIconsForResource = vi.fn()
    const setStringValues = vi.fn()
    const outputToResourceEntries = vi.fn()
    const outputResource = vi.fn()
    return {
      replaceIconsForResource,
      setStringValues,
      outputToResourceEntries,
      outputResource,
      resedit: {
        NtExecutable: {
          from: vi.fn((buffer) => ({
            source: buffer,
            generate: () => Buffer.concat([Buffer.from('PATCHED:'), buffer]),
          })),
        },
        NtExecutableResource: {
          from: vi.fn(() => ({
            entries: [],
            outputResource,
          })),
        },
        Data: {
          IconFile: {
            from: vi.fn(() => ({
              icons: [{ data: Buffer.from('frame-16') }, { data: Buffer.from('frame-256') }],
            })),
          },
        },
        Resource: {
          IconGroupEntry: {
            fromEntries: vi.fn(() => [{ id: 1, lang: 1033 }]),
            replaceIconsForResource,
          },
          VersionInfo: {
            fromEntries: vi.fn(() => []),
            createEmpty: vi.fn(() => ({
              setStringValues,
              outputToResourceEntries,
            })),
          },
        },
      },
    }
  }

  it('skips on non-Windows platforms and when assets are missing', () => {
    expect(ensureElectronDevIcon({ platform: 'darwin', silent: true })).toEqual({
      status: 'skipped',
      reason: 'non-win32',
    })
    expect(ensureElectronDevIcon({
      platform: 'win32',
      exePath: path.join(artifactRoot, 'missing-electron.exe'),
      iconPath: path.join(artifactRoot, 'missing-icon.ico'),
      silent: true,
    })).toEqual({
      status: 'skipped',
      reason: 'missing-asset',
    })
  })

  it('embeds icon once, skips when up to date, and re-embeds if icon changes', () => {
    const { exePath, iconPath, stampPath } = makeFixture()
    const fake = createFakeResedit()

    const first = ensureElectronDevIcon({
      platform: 'win32',
      exePath,
      iconPath,
      stampPath,
      resedit: fake.resedit,
      notifyShell: false,
      silent: true,
    })
    expect(first).toEqual({ status: 'updated', exePath })
    expect(fs.readFileSync(exePath, 'utf8')).toBe('PATCHED:ORIGINAL-EXE')
    expect(fake.replaceIconsForResource).toHaveBeenCalledOnce()
    expect(fake.replaceIconsForResource).toHaveBeenCalledWith(
      [],
      1,
      1033,
      [Buffer.from('frame-16'), Buffer.from('frame-256')],
    )
    expect(fake.setStringValues).toHaveBeenCalledWith(
      { lang: 1033, codepage: 1200 },
      { ProductName: '鸿宝书', FileDescription: '鸿宝书' },
    )
    expect(fake.outputToResourceEntries).toHaveBeenCalledOnce()
    expect(fake.outputResource).toHaveBeenCalledOnce()

    const second = ensureElectronDevIcon({
      platform: 'win32',
      exePath,
      iconPath,
      stampPath,
      resedit: fake.resedit,
      notifyShell: false,
      silent: true,
    })
    expect(second).toEqual({ status: 'up-to-date', exePath })
    expect(fake.replaceIconsForResource).toHaveBeenCalledOnce()

    fs.writeFileSync(iconPath, Buffer.from('HBS-ICO-V2'))
    const third = ensureElectronDevIcon({
      platform: 'win32',
      exePath,
      iconPath,
      stampPath,
      resedit: fake.resedit,
      notifyShell: false,
      silent: true,
    })
    expect(third).toEqual({ status: 'updated', exePath })
    expect(fake.replaceIconsForResource).toHaveBeenCalledTimes(2)
  })
})

describe('Electron native readiness command', () => {
  const source = fs.readFileSync(path.join(directory, 'ensure-electron-native.cjs'), 'utf8')
  const sqliteRoot = path.dirname(require.resolve('better-sqlite3/package.json'))
  const electron = require('electron')
  const binaryName = `${process.platform}-${process.arch}.node`
  const goodBinary = ['build/Debug/better_sqlite3.node', 'build/Release/better_sqlite3.node', `prebuilds/${binaryName}`]
    .map(name => path.join(sqliteRoot, name)).find(file => fs.existsSync(file))
  const fixtures = []
  const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) {
      if (path.dirname(fixture) !== artifactRoot) throw new Error('Unexpected SQLite test fixture path')
      fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  function fixture({ brokenRelease = true, brokenPrebuild = false, includeRelease = true, debug = false } = {}) {
    fs.mkdirSync(artifactRoot, { recursive: true })
    const root = fs.mkdtempSync(path.join(artifactRoot, 'electron-native-recovery-'))
    fixtures.push(root)
    // Keep resolution scoped to the fixture's binding, including the external probe and source rebuild.
    for (const name of ['scripts/build/probe-electron-sqlite.cjs', 'third_party/sqlite/sqlite-3.55.0.zip']) {
      fs.cpSync(path.join(repositoryRoot, name), path.join(root, name))
    }
    const moduleRoot = path.join(root, 'node_modules/better-sqlite3')
    fs.mkdirSync(moduleRoot, { recursive: true })
    for (const name of ['lib', 'src', 'deps', 'binding.gyp', 'package.json']) {
      fs.cpSync(path.join(sqliteRoot, name), path.join(moduleRoot, name), { recursive: true })
    }
    const prebuild = path.join(moduleRoot, 'prebuilds', binaryName)
    const release = path.join(moduleRoot, 'build/Release/better_sqlite3.node')
    const debugBinary = path.join(moduleRoot, 'build/Debug/better_sqlite3.node')
    fs.mkdirSync(path.dirname(prebuild), { recursive: true })
    if (brokenPrebuild) fs.writeFileSync(prebuild, 'controlled unloadable bundled prebuild')
    else fs.copyFileSync(goodBinary, prebuild)
    if (includeRelease) {
      fs.mkdirSync(path.dirname(release), { recursive: true })
      if (brokenRelease) fs.writeFileSync(release, 'controlled unloadable Release binary')
      else fs.copyFileSync(goodBinary, release)
    }
    if (debug) {
      fs.mkdirSync(path.dirname(debugBinary), { recursive: true })
      fs.writeFileSync(debugBinary, 'controlled unloadable Debug binary')
      fs.unlinkSync(prebuild)
    }
    return { root, moduleRoot, prebuild, release, debugBinary }
  }

  function runEntry(target, { force = false, buildFails = false, invalidCandidate = false, finalProbeFails = false, publishFails = false, rollbackFails = false } = {}) {
    const calls = []
    let builds = 0
    let probes = 0
    let published = false
    const hadOriginal = [target.prebuild, target.debugBinary, target.release].some((file) => fs.existsSync(file))
    const run = vi.fn((executable, args, options) => {
      if (executable === electron) {
        probes += 1
        const result = finalProbeFails && builds > 0 && args.length === 1
          ? { status: 1, stderr: 'controlled final default-loader failure' }
          : spawnSync(executable, args, options)
        calls.push({ kind: 'probe', result })
        return result
      }
      builds += 1
      calls.push({ kind: 'build', executable, args, options })
      if (buildFails) return { status: 1, stderr: 'controlled compiler failure' }
      // Model only the compiler; every native load/query is a real Electron process.
      const output = path.join(options.cwd, 'build/Release/better_sqlite3.node')
      fs.mkdirSync(path.dirname(output), { recursive: true })
      if (invalidCandidate) fs.writeFileSync(output, 'controlled invalid source-build output')
      else fs.copyFileSync(goodBinary, output)
      return { status: 0 }
    })
    const entryModule = { exports: {} }
    const entryRequire = (name) => {
      if (name === 'node:child_process') return { spawnSync: run }
      if (name === 'node:fs' && (publishFails || rollbackFails)) {
        return {
          ...fs,
          renameSync(from, to) {
            if (publishFails) throw new Error('controlled publication failure')
            if (published) throw new Error('controlled rollback failure')
            fs.renameSync(from, to)
            published = true
          },
          unlinkSync(file) {
            if (rollbackFails) throw new Error('controlled rollback failure')
            fs.unlinkSync(file)
          },
        }
      }
      return require(name)
    }
    entryRequire.resolve = (name, ...options) => name === 'better-sqlite3/package.json'
      ? path.join(target.moduleRoot, 'package.json')
      : require.resolve(name, ...options)
    entryRequire.main = entryModule
    const host = {
      execPath: 'controlled-node.exe',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SENTINEL: 'kept' },
      argv: ['controlled-node.exe', 'ensure-electron-native.cjs', ...(force ? ['--rebuild'] : [])],
      exitCode: 0,
    }
    const output = { log: vi.fn(), error: vi.fn() }
    vm.runInNewContext(source, {
      require: entryRequire,
      module: entryModule,
      __dirname: path.join(target.root, 'scripts', 'build'),
      process: host,
      console: output,
      Buffer,
    })
    const temporaryRoot = path.join(target.root, '.tmp')
    const staging = fs.existsSync(temporaryRoot) ? fs.readdirSync(temporaryRoot) : []
    if (rollbackFails && hadOriginal) {
      expect(staging).toHaveLength(1)
      expect(fs.existsSync(path.join(temporaryRoot, staging[0], 'original.node'))).toBe(true)
    } else {
      expect(staging, output.error.mock.calls[0]?.[0]).toEqual([])
    }
    expect(fs.readdirSync(target.moduleRoot, { recursive: true }).filter((file) => file.endsWith('.tmp'))).toEqual([])
    return { run, host, output, calls, builds, probes, staging }
  }

  function readDefault(target) {
    const result = spawnSync(electron, ['-e', `
      const D = require('better-sqlite3')
      const d = new D(':memory:')
      console.log(JSON.stringify({row:d.prepare('SELECT 1 AS ok').get(),native:Object.keys(require.cache).find(p=>p.endsWith('.node'))}))
      d.close()
    `], { cwd: target.root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true })
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout.trim())
  }

  it('reuses an intact bundled module without compiling or changing either binary', () => {
    const target = fixture({ brokenRelease: false })
    const original = [digest(target.prebuild), digest(target.release)]
    const result = runEntry(target)
    expect(result.host.exitCode).toBe(0)
    expect(result.probes).toBe(1)
    expect(result.builds).toBe(0)
    expect(JSON.parse(result.calls[0].result.stdout)).toMatchObject({ sqlite: expect.any(String), fts5: true })
    expect([digest(target.prebuild), digest(target.release)]).toEqual(original)
    expect(result.run.mock.calls[0][2].env.SENTINEL).toBe('kept')
  })

  it('repairs a bad Release binary despite a good bundled prebuild and verifies the normal loader', () => {
    const target = fixture()
    const result = runEntry(target)
    expect(result.host.exitCode, result.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(result.builds).toBe(1)
    const build = result.calls.find((call) => call.kind === 'build')
    expect(build.args).toContain('--force_build=1')
    expect(build.args).toContain(`--target=${require('electron/package.json').version}`)
    expect(build.options.cwd).not.toBe(target.moduleRoot)
    expect(build.options.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(digest(target.release)).toBe(digest(goodBinary))
    expect(readDefault(target)).toEqual({ row: { ok: 1 }, native: target.release })
  })

  it('repairs a bad bundled prebuild when Release is absent', () => {
    const target = fixture({ includeRelease: false, brokenPrebuild: true })
    const result = runEntry(target)
    expect(result.host.exitCode, result.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(result.builds).toBe(1)
    expect(digest(target.prebuild)).toBe(digest(goodBinary))
    expect(readDefault(target)).toEqual({ row: { ok: 1 }, native: target.prebuild })
  })

  it('preserves both original binaries after a failed build and can retry', () => {
    const target = fixture()
    const original = [digest(target.prebuild), digest(target.release)]
    const failed = runEntry(target, { buildFails: true })
    expect(failed.host.exitCode).toBe(1)
    expect(failed.output.error.mock.calls[0][0].message).toContain('compiler failure')
    expect([digest(target.prebuild), digest(target.release)]).toEqual(original)
    const retried = runEntry(target)
    expect(retried.host.exitCode, retried.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(readDefault(target).row).toEqual({ ok: 1 })
  })

  it('keeps the original binary when the compiled candidate cannot open a database', () => {
    const target = fixture()
    const original = digest(target.release)
    const result = runEntry(target, { invalidCandidate: true })
    expect(result.host.exitCode).toBe(1)
    expect(digest(target.release)).toBe(original)
    expect(result.output.error.mock.calls[0][0].message).toContain('candidate')
  })

  it('restores the original binary if the final normal-loader probe fails', () => {
    const target = fixture()
    const original = digest(target.release)
    const result = runEntry(target, { finalProbeFails: true })
    expect(result.host.exitCode).toBe(1)
    expect(digest(target.release)).toBe(original)
    expect(result.output.error.mock.calls[0][0].message).toContain('final default-loader failure')
  })

  it('preserves the original binary and cleans staging if publishing the candidate fails', () => {
    const target = fixture()
    const original = digest(target.release)
    const result = runEntry(target, { publishFails: true })
    expect(result.host.exitCode).toBe(1)
    expect(digest(target.release)).toBe(original)
    expect(result.output.error.mock.calls[0][0].message).toContain('publication failure')
  })

  it('restores an originally absent binary after final failure and can recover into Release', () => {
    const target = fixture()
    fs.unlinkSync(target.prebuild)
    fs.unlinkSync(target.release)
    const failed = runEntry(target, { finalProbeFails: true })
    expect(failed.host.exitCode).toBe(1)
    expect(fs.existsSync(target.release)).toBe(false)
    const retried = runEntry(target)
    expect(retried.host.exitCode, retried.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(readDefault(target)).toEqual({ row: { ok: 1 }, native: target.release })
  })

  it('retains the original outside node_modules and reports its path if rollback itself fails', () => {
    const target = fixture()
    const original = digest(target.release)
    const result = runEntry(target, { finalProbeFails: true, rollbackFails: true })
    const retained = path.join(target.root, '.tmp', result.staging[0], 'original.node')
    expect(result.host.exitCode).toBe(1)
    expect(digest(retained)).toBe(original)
    expect(result.output.error.mock.calls[0][0].message).toContain(`original retained at ${retained}`)
  })

  it('reports an unremovable new binary without claiming a nonexistent original backup', () => {
    const target = fixture()
    fs.unlinkSync(target.prebuild)
    fs.unlinkSync(target.release)
    const result = runEntry(target, { finalProbeFails: true, rollbackFails: true })
    expect(result.host.exitCode).toBe(1)
    expect(result.output.error.mock.calls[0][0].message).toContain(`newly published binary at ${target.release}`)
    expect(result.output.error.mock.calls[0][0].message).not.toContain('original retained')
  })

  it('repairs the Debug path when it precedes Release and no bundled prebuild exists', () => {
    const target = fixture({ debug: true, brokenRelease: false })
    const result = runEntry(target)
    expect(result.host.exitCode, result.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(readDefault(target)).toEqual({ row: { ok: 1 }, native: target.debugBinary })
    expect(fs.existsSync(target.prebuild)).toBe(false)
  })

  it('uses the same verified recovery for an explicit rebuild even when SQLite already works', () => {
    const target = fixture({ brokenRelease: false })
    const result = runEntry(target, { force: true })
    expect(result.host.exitCode, result.output.error.mock.calls[0]?.[0]).toBe(0)
    expect(result.builds).toBe(1)
    expect(readDefault(target).native).toBe(target.release)
  })
})

describe('Vitest Electron environment', () => {
  it('runs tests in the application ABI selected by the launcher', () => {
    expect(process.versions.electron).toMatch(/^\d+\.\d+\.\d+/)
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(process.env.HBS_VITEST_RUNTIME).toBe('electron-node')
  })

  it('canonicalizes the test temp root before exposing it to security-sensitive fixtures', () => {
    const artifactBase = path.join(process.cwd(), '.tmp', 'test-artifacts')
    fs.mkdirSync(artifactBase, { recursive: true })
    const runDirectory = fs.mkdtempSync(path.join(artifactBase, 'run-vitest-env-'))
    const nestedDirectory = path.join(runDirectory, 'nested')
    fs.mkdirSync(nestedDirectory)
    const lexicalAlias = path.join(nestedDirectory, '..')

    try {
      const environment = electronNodeEnvironment({
        TEMP: lexicalAlias,
        TMP: path.join(runDirectory, 'ignored-tmp'),
        TMPDIR: path.join(runDirectory, 'ignored-tmpdir'),
        TEST_SENTINEL: 'preserved',
      })
      const canonicalRoot = fs.realpathSync.native(runDirectory)

      expect(environment).toMatchObject({
        TEMP: canonicalRoot,
        TMP: canonicalRoot,
        TMPDIR: canonicalRoot,
        TEST_SENTINEL: 'preserved',
        ELECTRON_RUN_AS_NODE: '1',
        HBS_VITEST_RUNTIME: 'electron-node',
      })
    } finally {
      fs.rmSync(runDirectory, { recursive: true, force: true })
    }
  })
})

describe('isolated performance measurements', () => {
  function sendSample(start) {
    return {
      marks: { conversation: start, userMessage: start + 1, firstModel: start + 4, completed: start + 6 },
      host: { spans: [
        { name: 'workspaceAssets', start: start + 1, duration: 2 },
        { name: 'firstModel', start: start + 4, duration: 0 },
      ] },
      ipc: [],
    }
  }

  function report(start = 0) {
    const plan = workload(false)
    const results = Array.from({ length: plan.samples }, (_, index) => sendSample(start + index))
    return {
      ok: true,
      suite: { selected: ['send'], fingerprint: 'fixture' },
      environment: { machine: 'test' },
      plan,
      displays: { send: { scale: 1 } },
      metrics: measure('send', { results }, plan),
    }
  }

  it('computes nearest ranks and reports shifts without fabricating ratios for a zero baseline', () => {
    const baseline = report()
    const current = report(30)
    expect(baseline.metrics['send.conversationMs']).toEqual({ count: 30, p25: 7, p50: 14, p75: 22, p95: 28, max: 29 })
    expect(baseline.metrics['send.firstModelMs']).toMatchObject({ p50: 18, p95: 32 })
    expect(baseline.metrics['send.workspaceAssetsMs']).toMatchObject({ p50: 2, p95: 2 })
    const result = compare(baseline, current)
    expect(result['send.conversationMs']).toMatchObject({ shiftedHigher: true, deltaP50: 30, deltaP95: 30 })
    expect(result['send.firstModelMs'].deltaP50).toBe(30)
    expect(result['send.workspaceAssetsMs'].deltaP50).toBe(0)
    expect(result['send.ipcCount'].percentP50).toBeNull()
    expect(compare(baseline, report(1))['send.conversationMs'].shiftedHigher).toBe(false)
  })

  it.each([
    { ok: false }, { environment: { machine: 'other' } }, { suite: { fingerprint: 'changed' } },
    { plan: workload(true) }, { metrics: {} }, { displays: { send: { scale: 2 } } },
  ])('refuses an incompatible report %j', (change) => {
    expect(() => compare({ ...report(), ...change }, report())).toThrow(/Incompatible/)
  })

  it('rejects malformed distributions and unequal sample counts', () => {
    const baseline = report()
    baseline.metrics['send.userMessageMs'].p95 = null
    expect(() => compare(baseline, report())).toThrow(/Invalid metric/)
    const short = report()
    short.metrics['send.userMessageMs'].count--
    expect(() => compare(short, report())).toThrow(/sample count/)
  })

  it('separates smoke measurements from latency comparisons and fails on missing events', () => {
    const plan = workload(true)
    const results = Array.from({ length: plan.samples }, (_, index) => sendSample(index))
    expect(measure('send', { results }, plan)['send.completedMs'].p95).toBeNull()
    expect(() => measure('send', { results: results.slice(1) }, plan)).toThrow(/samples/)
    for (const completed of [-1, NaN, Infinity, undefined, null]) {
      const partial = [...results]
      partial[0] = { ...results[0], marks: { ...results[0].marks, completed } }
      expect(() => measure('send', { results: partial }, plan)).toThrow(/samples/)
    }
  })

  it('rejects a missing first model timestamp or workspace preparation span even if the turn completed', () => {
    const plan = workload(true)
    const results = Array.from({ length: plan.samples }, (_, index) => sendSample(index))
    delete results[0].marks.firstModel
    expect(() => measure('send', { results }, plan)).toThrow(/send\.firstModelMs/)
    results[0] = sendSample(0)
    results[0].host.spans = results[0].host.spans.filter(span => span.name !== 'workspaceAssets')
    expect(() => measure('send', { results }, plan)).toThrow(/send\.workspaceAssetsMs/)
  })

  it('distinguishes an inactive counter from actual history work during typing', () => {
    const plan = workload(true)
    const work = { UserMessageTemplate: 1, AssistantMessageTemplate: 1, buildReplyTimeline: 1 }
    const raw = {
      viewport: { expandedStateSurvivedUnmount: true },
      results: plan.chatRounds.map((rounds) => ({
        rounds,
        before: { messageRows: 6, work: { ...work } },
        snapshot: { messageRows: 6 },
        samples: ['idle-input', 'active-input', 'menu-open', 'stream', 'stream'].flatMap((action) =>
          Array.from({ length: plan.samples }, () => ({ action, eventToTwoFramesMs: 30, dispatchMs: 1, work: {} }))),
      })),
    }
    expect(() => measure('chat', raw, plan)).not.toThrow()
    raw.results[1].samples[0].work.buildReplyTimeline = 1
    expect(() => measure('chat', raw, plan)).toThrow(/repeated/)
    raw.results[1].before.work.buildReplyTimeline = 0
    expect(() => measure('chat', raw, plan)).toThrow(/Inactive probe/)
  })
})
