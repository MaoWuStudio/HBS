// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build, createLogger } from 'vite'
import { resolveViteConfig } from 'vite-plugin-electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES } from '../../packages/frontend-api/src/annotationAttachments.ts'

const { electronOptions } = vi.hoisted(() => ({ electronOptions: [] }))
vi.mock('vite-plugin-electron', async (importOriginal) => ({
  ...await importOriginal(),
  default: (options) => {
    electronOptions.push(options)
    return []
  },
}))
import viteConfig from '../../vite.config.mts'

const project = fileURLToPath(new URL('../..', import.meta.url))

describe('Electron Frontend API build input', () => {
  const entry = '\0hbs-frontend-api-build-probe'
  const stalePackage = '\0stale-frontend-api-plugin'
  const probe = `
export {
  HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES as chunkBytes,
  HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES as browserChunkBytes,
} from '@hongbaoshu/frontend-api/plugin'
`

  afterEach(() => {
    vi.unstubAllEnvs()
    electronOptions.length = 0
  })

  it.each([
    ['serve', 'stale'], ['serve', 'missing'],
    ['build', 'stale'], ['build', 'missing'],
  ])('uses current exports for %s when package output is %s', async (command, artifact) => {
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '0')
    const mode = command === 'serve' ? 'development' : 'production'
    viteConfig({ command, mode, isPreview: false, isSsrBuild: false })
    const options = electronOptions.at(-1)
    expect(options).toHaveLength(4)

    for (const option of options) {
      const config = resolveViteConfig({ ...option, entry: 'hbs-frontend-api-build-probe', vite: { ...option.vite, mode } })
      const modules = []
      const output = await build({
        ...config,
        configFile: false,
        root: project,
        logLevel: 'silent',
        plugins: [...config.plugins ?? [], {
          name: 'hbs-frontend-api-build-probe',
          enforce: 'pre',
          resolveId(id) {
            if (path.basename(id) === 'hbs-frontend-api-build-probe') return entry
            // Source aliases run first. If an Electron surface loses its alias,
            // reproduce the old/missing package artifact without touching dist.
            if (id === '@hongbaoshu/frontend-api/plugin') {
              return artifact === 'stale' ? stalePackage : '\0missing-frontend-api-plugin'
            }
          },
          load(id) {
            if (id === entry) return probe
            if (id === stalePackage) return 'export const HBS_BROWSER_ANNOTATION_ATTACHMENT_CHUNK_BYTES = 1'
            if (id === '\0missing-frontend-api-plugin') throw new Error('Frontend API dist/plugin.js has not been built')
          },
          generateBundle() { modules.push(...this.getModuleIds()) },
        }],
        build: { ...config.build, write: false, emptyOutDir: false, minify: false },
      })
      const chunk = (Array.isArray(output) ? output : [output]).flatMap((bundle) => bundle.output)
        .find((item) => item.type === 'chunk' && item.isEntry)
      expect(chunk).toBeDefined()
      const module = { exports: {} }
      new Function('module', 'exports', chunk.code)(module, module.exports)
      expect(module.exports).toMatchObject({
        chunkBytes: HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES,
        browserChunkBytes: HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES,
      })
      expect(modules.map((file) => path.normalize(file))).toContain(path.join(project, 'packages/frontend-api/src/annotationAttachments.ts'))
      expect(modules.some((file) => /\/packages\/frontend-api\/dist\//u.test(file.replaceAll('\\', '/')))).toBe(false)
    }
  })
})

describe('single frontend build boundary', () => {
  const sharedModules = [
    'D:/HBS files/src/main.tsx',
    'D:/HBS files/src/frontend-runtime/DefaultHbsFrontendRuntime.tsx',
  ]

  function boundaryPlugin(mode) {
    const previousRendererOnlyBuild = process.env.HBS_RENDERER_ONLY_BUILD
    process.env.HBS_RENDERER_ONLY_BUILD = '1'
    try {
      const config = viteConfig({
        command: 'build',
        isPreview: false,
        isSsrBuild: false,
        mode,
      })
      return config.plugins
        .flat(Infinity)
        .find((plugin) => plugin?.name === 'hbs-single-frontend-build-boundary')
    } finally {
      if (previousRendererOnlyBuild === undefined) {
        delete process.env.HBS_RENDERER_ONLY_BUILD
      } else {
        process.env.HBS_RENDERER_ONLY_BUILD = previousRendererOnlyBuild
      }
    }
  }

  function checkModules(plugin, moduleIds) {
    expect(plugin).toBeDefined()
    expect(typeof plugin.generateBundle).toBe('function')
    plugin.generateBundle.call({
      error(message) {
        throw new Error(String(message))
      },
      getModuleIds() {
        return moduleIds.values()
      },
    })
  }

  it('keeps the minimal acceptance frontend out of the default product build', () => {
    const plugin = boundaryPlugin('production')

    expect(() => checkModules(plugin, [
      ...sharedModules,
      'D:\\HBS files\\src\\frontends\\default\\DefaultFrontendRoot.tsx',
      'D:\\HBS files\\src\\frontends\\minimal\\MinimalFrontendRoot.tsx',
    ])).toThrow(/default frontend build crossed its single-frontend boundary: .*src\/frontends\/minimal\/MinimalFrontendRoot\.tsx/u)
  })

  it('keeps the default product frontend out of the minimal acceptance build', () => {
    const plugin = boundaryPlugin('frontend-minimal')

    expect(() => checkModules(plugin, [
      ...sharedModules,
      'D:/HBS files/src/frontends/minimal/MinimalFrontendRoot.tsx',
      'D:/HBS files/src/frontends/default/DefaultFrontendRoot.tsx',
    ])).toThrow(/minimal frontend build crossed its single-frontend boundary: .*src\/frontends\/default\/DefaultFrontendRoot\.tsx/u)
  })
})

describe('Electron Harness Core build input', () => {
  const entry = '\0hbs-core-build-probe'
  const stalePackage = '\0stale-core-package'
  const probe = `
import { createHarnessCore, UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR } from '@hongbaoshu/harness-core'
export async function check() {
  const controller = new AbortController()
  let samples = 0, leaves = 0
  const model = { async *stream(request) {
    if (request.messages.some(message => message.role === 'assistant' && !message.content.length && !message.toolCalls?.length && !message.providerContinuation && !message.finalOutput)) throw new Error('Empty assistant reached the Provider')
    if (request.turnId.startsWith('compaction:')) {
      if (JSON.stringify(request.messages).includes('private-child-result')) throw new Error('Hidden child reached the summary model')
      yield { type: 'text_delta', delta: 'Retain the user task and the completed parent result.' }; yield { type: 'done' }; return
    }
    samples += 1
    if (samples === 1) { controller.abort(); return }
    if (samples === 2) { yield { type: 'tool_call', call: { id: 'parent', name: 'run_code', arguments: {}, argumentsJson: '{}' } }; yield { type: 'done', finishReason: 'tool_calls' }; return }
    yield { type: 'text_delta', delta: 'Conversation continued.' }; yield { type: 'done' }
  } }
  const core = createHarnessCore({ model, inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR, tools: [
    { name: 'run_code', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: async context => {
      await context.invokeTool({ id: 'child', name: 'read', arguments: {}, argumentsJson: '{}' })
      return { status: 'completed', content: [{ type: 'text', text: 'Aggregated parent result.' }] }
    } },
    { name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => { leaves += 1; return { status: 'completed', content: [{ type: 'text', text: 'private-child-result' }] } } },
  ] })
  const collect = async stream => { const events = []; for await (const event of stream) events.push(event); return events }
  const cancelled = await collect(core.runTurn({ sessionId: 'build-probe', assistantMessageId: 'cancelled-anchor', message: [{ type: 'text', text: 'Stop this turn.' }], signal: controller.signal, automaticTokenCompaction: false }))
  const stopped = await core.getSession('build-probe')
  const resumed = await collect(core.runTurn({ sessionId: 'build-probe', message: [{ type: 'text', text: 'Continue in the same session.' }], automaticTokenCompaction: false }))
  const before = await core.getSession('build-probe')
  const compacted = await core.compactSession({ sessionId: 'build-probe', inputCapacityTokens: 100000 })
  const continued = await collect(core.runTurn({ sessionId: 'build-probe', message: [{ type: 'text', text: 'Observe without repeating the operation.' }], automaticTokenCompaction: false }))
  return { cancelled: cancelled.at(-1)?.type, anchorRetained: stopped.messages.some(message => message.id === 'cancelled-anchor' && !message.content.length),
    resumed: resumed.at(-1)?.type, compacted: compacted.status, nestedHistoryRetained: before.messages.some(message => message.modelVisibility === 'history_only'),
    unchangedHistory: JSON.stringify(compacted.session.messages) === JSON.stringify(before.messages),
    checkpointIds: compacted.checkpoint?.sourceMessageIds, rawIds: before.messages.map(message => message.id), continued: continued.at(-1)?.type, leaves }
}
`

  afterEach(() => {
    vi.unstubAllEnvs()
    electronOptions.length = 0
  })

  it('builds the real production surfaces without redundant dynamic imports and keeps heavy chat owners deferred', async () => {
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '0')
    const renderer = viteConfig({ command: 'build', mode: 'production', isPreview: false, isSsrBuild: false })
    const options = electronOptions.at(-1)
    const logger = createLogger('info', { allowClearScreen: false })
    const warnings = []
    const warn = logger.warn.bind(logger)
    logger.warn = (message, details) => {
      warnings.push(message)
      warn(message, details)
    }
    const surfaces = [renderer, ...options.map((option) => resolveViteConfig(option))]
    let mainOutput
    for (const [index, surface] of surfaces.entries()) {
      const output = await build({
        ...surface,
        configFile: false,
        root: project,
        customLogger: logger,
        build: { ...surface.build, write: false, emptyOutDir: false },
      })
      if (index === 1) mainOutput = (Array.isArray(output) ? output : [output]).flatMap((bundle) => bundle.output)
    }
    expect(warnings.filter((message) => /INEFFECTIVE_DYNAMIC_IMPORT|unsupported by `configLoader: 'native'`/u.test(message))).toEqual([])
    const main = mainOutput.find((chunk) => chunk.type === 'chunk' && chunk.isEntry && chunk.name === 'main')
    expect(main).toBeDefined()
    expect(mainOutput.some((chunk) => chunk.type === 'chunk' && chunk.isEntry && chunk.name === 'programmatic-worker')).toBe(true)
    for (const source of ['electron/services/chat/dispatch/chat-runtime.ts', 'electron/services/chat/selection-ai/selection-ai-persisted-run-coordinator.ts']) {
      const owner = mainOutput.find((chunk) => chunk.type === 'chunk' && Object.keys(chunk.modules).some((file) => file.replaceAll('\\', '/').endsWith(`/${source}`)))
      expect(owner, source).toBeDefined()
      expect(owner.fileName).not.toBe(main.fileName)
    }
  }, 60_000)

  it.each([['serve', false], ['build', false], ['build', true]])('checks current Core source for %s (lost Main alias control: %s)', async (command, lostMainAlias) => {
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '0')
    viteConfig({ command, mode: command === 'serve' ? 'development' : 'production', isPreview: false, isSsrBuild: false })
    let main = electronOptions.at(-1).find((option) => Object.values(typeof option.entry === 'object' ? option.entry : {}).includes('electron/main.ts'))
    expect(main).toBeDefined()
    if (lostMainAlias) main = { ...main, vite: { ...main.vite, resolve: { ...main.vite.resolve, alias: {} } } }
    const worker = main.entry['programmatic-worker']
    expect(worker).toBe('electron/services/tools/programmatic/programmatic-worker.ts')
    const config = resolveViteConfig({
      ...main,
      entry: { main: 'hbs-core-build-probe', 'programmatic-worker': worker },
      vite: { ...main.vite, mode: command === 'serve' ? 'development' : 'production' },
    })
    const modules = []
    const output = await build({
      ...config,
      configFile: false,
      root: project,
      logLevel: 'silent',
      plugins: [...config.plugins ?? [], {
        name: 'hbs-core-build-probe',
        enforce: 'pre',
        resolveId(id) {
          if (path.basename(id) === 'hbs-core-build-probe') return entry
          if (id === '@hongbaoshu/harness-core') return stalePackage
        },
        load(id) {
          if (id === entry) return probe
          if (id === stalePackage) return 'export const UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR = {}; export function createHarnessCore() { throw new Error("Stale Core package artifact loaded") }'
        },
        generateBundle() { modules.push(...this.getModuleIds()) },
      }],
      build: { ...config.build, write: false },
    })
    const chunks = (Array.isArray(output) ? output : [output]).flatMap((bundle) => bundle.output).filter((item) => item.type === 'chunk')
    expect(chunks.some((chunk) => chunk.isEntry && chunk.name === 'programmatic-worker')).toBe(true)
    const cache = new Map()
    const evaluate = (filename) => {
      if (cache.has(filename)) return cache.get(filename)
      const chunk = chunks.find((item) => item.fileName === filename)
      if (!chunk) throw new Error(`Unexpected build dependency: ${filename}`)
      const module = { exports: {} }
      cache.set(filename, module)
      const loadChunk = (request) => evaluate(path.posix.normalize(path.posix.join(path.posix.dirname(filename), request))).exports
      new Function('module', 'exports', 'require', chunk.code)(module, module.exports, loadChunk)
      return module
    }
    const module = evaluate(chunks.find((chunk) => chunk.isEntry && chunk.name === 'main').fileName)
    if (lostMainAlias) {
      await expect(module.exports.check()).rejects.toThrow('Stale Core package artifact loaded')
      return
    }
    const result = await module.exports.check()
    expect(result).toMatchObject({
      cancelled: 'turn_cancelled',
      anchorRetained: true,
      resumed: 'turn_completed',
      compacted: 'compacted',
      nestedHistoryRetained: true,
      unchangedHistory: true,
      continued: 'turn_completed',
      leaves: 1,
    })
    expect(result.checkpointIds).toEqual(result.rawIds)
    expect(modules.map((file) => path.normalize(file))).toContain(path.join(project, 'packages/harness-core/src/context.ts'))
    expect(modules.map((file) => path.normalize(file))).toContain(path.join(project, worker))
    expect(modules.some((file) => /\/packages\/harness-core\/dist\//u.test(file.replace(/\\/gu, '/')))).toBe(false)
  })
})

describe('startup tool catalog bundle', () => {
  it('bundles the startup tool catalog without model parameter factories', async () => {
    const result = await build({
      configFile: false,
      root: project,
      logLevel: 'silent',
      build: {
        write: false,
        emptyOutDir: false,
        lib: { entry: path.join(project, 'shared/tools/canonicalToolRegistry.ts'), formats: ['es'] },
      },
    })
    const outputs = Array.isArray(result) ? result.flatMap((item) => item.output) : result.output
    const included = outputs.filter((item) => item.type === 'chunk').flatMap((chunk) => Object.entries(chunk.modules)
      .filter(([, module]) => module.renderedLength > 0)
      .map(([id]) => path.relative(project, id).replaceAll('\\', '/')))
    expect(included).toContain('shared/tools/canonicalToolRegistry.ts')
    expect(included.filter((module) => /(?:dedicatedRuntimeToolSchema|desktopBuiltinToolModelDefinitions|builtinToolModelDefinitions|clarification)\.ts$/.test(module))).toEqual([])
  })
})

describe('Electron development startup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    electronOptions.length = 0
  })

  function devEntries(platform) {
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '0')
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: platform },
      title: { value: 'npm run dev', writable: true },
      electronApp: { value: undefined, writable: true },
    }))
    viteConfig({ command: 'serve', mode: 'development' })
    return electronOptions.at(-1)
  }

  it('tags only Electron development chunks and skips cleanup for renderer-only and release builds', () => {
    const plugins = (command) => viteConfig({ command, mode: 'development' }).plugins.flat(Infinity)
      .filter(Boolean).map((plugin) => plugin.name)
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '0')
    expect(plugins('serve')).toContain('hbs-clean-previous-electron-chunks')
    for (const entry of electronOptions.at(-1)) {
      expect(entry.vite.build.rollupOptions.output.chunkFileNames).toBe(`hbs-dev-${process.pid}-[name]-[hash].js`)
    }
    expect(plugins('build')).not.toContain('hbs-clean-previous-electron-chunks')
    for (const entry of electronOptions.at(-1)) {
      expect(entry.vite.build.rollupOptions?.output?.chunkFileNames).toBeUndefined()
    }
    vi.stubEnv('HBS_RENDERER_ONLY_BUILD', '1')
    expect(plugins('serve')).not.toContain('hbs-clean-previous-electron-chunks')
  })

  it('restores only the Windows launcher title after npm starts the dev server', () => {
    vi.stubEnv('HBS_DEV_LAUNCHER_TITLE', undefined)
    devEntries('win32')
    expect(process.title).toBe('npm run dev')
    vi.stubEnv('HBS_DEV_LAUNCHER_TITLE', 'HBS | PowerShell 7.7.1 | npm run dev')
    devEntries('win32')
    expect(process.title).toBe('HBS | PowerShell 7.7.1 | npm run dev')
    devEntries('linux')
    expect(process.title).toBe('npm run dev')
  })

  it('keeps the Windows sandbox regardless of which entry finishes the initial build last', async () => {
    const entries = devEntries('win32')
    for (const entry of entries) {
      const startup = vi.fn()
      const reload = vi.fn()
      await entry.onstart({ startup, reload })
      expect(startup).toHaveBeenCalledExactlyOnceWith(['.'])
      expect(reload).not.toHaveBeenCalled()
    }
  })

  it('restarts Main, reloads preload and leaves worker-only rebuilds alone on Windows', async () => {
    const entries = devEntries('win32')
    process.electronApp = {}
    const startup = vi.fn()
    const reload = vi.fn()
    await entries.find(({ entry }) => entry.main).onstart({ startup, reload })
    await entries.find(({ entry }) => entry.preload).onstart({ startup, reload })
    await entries.find(({ entry }) => entry['session-state-worker']).onstart({ startup, reload })
    expect(startup).toHaveBeenCalledExactlyOnceWith(['.'])
    expect(reload).toHaveBeenCalledOnce()
  })

  it.each(['linux', 'darwin'])('preserves plugin startup defaults on %s', async (platform) => {
    const entries = devEntries(platform)
    expect(entries.find(({ entry }) => entry.main).onstart).toBeUndefined()
    const reload = vi.fn()
    await entries.find(({ entry }) => entry.preload).onstart({ reload })
    expect(reload).toHaveBeenCalledOnce()
  })
})

describe('Vite configuration loading', () => {
  const probe = `
    const { loadConfigFromFile } = await import('vite')
    const result = await loadConfigFromFile({ command: 'serve', mode: 'development' }, undefined, process.cwd(), undefined, undefined, process.argv[1])
    if (!result) throw new Error('Vite configuration was not discovered')
    console.log('HBS_CONFIG_PROBE ' + JSON.stringify({
      path: result.path,
      dependencies: result.dependencies,
      alias: result.config.resolve.alias,
      ignored: result.config.server.watch.ignored,
      plugins: result.config.plugins.flat(Infinity).filter(Boolean).map(plugin => plugin.name),
    }))
  `

  it.each(['bundle', 'native'])('loads the actual configuration and helpers without module-format warnings through %s', async (loader) => {
    const env = { ...process.env, HBS_RENDERER_ONLY_BUILD: '0' }
    // Exercise diagnostics, regardless of the invoking developer's preferences.
    delete env.VITE_CONFIG_NATIVE_IGNORE_WARNING
    delete env.NODE_NO_WARNINGS
    delete env.NODE_OPTIONS
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', probe, loader],
      { cwd: project, env, windowsHide: true, timeout: 20_000 },
    )
    expect(stdout + stderr).not.toMatch(/unsupported by `configLoader: 'native'`|MODULE_TYPELESS_PACKAGE_JSON|ESM syntax in a file loaded as CommonJS/u)
    const line = stdout.split(/\r?\n/u).find((value) => value.startsWith('HBS_CONFIG_PROBE '))
    expect(line, stdout + stderr).toBeDefined()
    const config = JSON.parse(line.slice('HBS_CONFIG_PROBE '.length))
    expect(path.normalize(config.path)).toBe(path.join(project, 'vite.config.mts'))
    expect(config.alias['@hongbaoshu/ai']).toBe(path.join(project, 'packages/ai/src/index.ts'))
    expect(config.alias['@hongbaoshu/harness-core']).toBe(path.join(project, 'packages/harness-core/src/index.ts'))
    expect(config.alias['@hbs-selected-frontend']).toBe(path.join(project, 'src/frontends/default/DefaultFrontendRoot.tsx'))
    expect(config.plugins).toContain('hbs-pdf-preview-assets')
    expect(config.plugins).toContain('vite-plugin-electron:dev')
    expect(config.plugins).toContain('vite-plugin-electron:prod')
    expect(config.ignored).toContain(`${path.join(project, '.tmp').replaceAll('\\', '/')}/**`)
    const dependencies = config.dependencies.map((value) => path.normalize(value))
    for (const helper of ['scripts/build/development-watch.mts', 'scripts/build/pdf-preview-assets.mts', 'src/shared/rendererChunkPolicy.mts']) {
      expect(dependencies).toContain(path.join(project, helper))
    }
  }, 25_000)
})
