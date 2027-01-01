// SPDX-License-Identifier: MPL-2.0
import * as catalogServices from '../../services/extensions/marketplace-catalog-service'
import { marketplaceModeration } from '../../services/extensions/marketplace-moderation'
import { PLUGIN_MARKETPLACE_CATALOG } from '@shared/extensions/pluginMarketplaceCatalog'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, promises as fs, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseAgentManagementRequest } from '@shared/contracts/agentManagement'
import { parsePluginManagementRequest } from '@shared/contracts/pluginManagement'
import { BUILTIN_MODULE_CHANNELS } from '@shared/extensions/builtinModules'
import { EXTENSION_CHANNELS, type ExtensionContributions, type ExtensionInstallResult } from '@shared/extensions/extensionContracts'
import type { McpServerRuntimeSnapshot } from '@shared/extensions/mcp'
import * as pluginManagement from '../../services/extensions/plugin-management'

type AnyHandler = (event: unknown, payload?: unknown) => unknown

const mocks = vi.hoisted(() => ({
  protocolHandlers: new Map<string, (request: Request) => Promise<Response>>(),
  showOpenDialog: vi.fn(),
  openPath: vi.fn(),
  storageRoot: '',
  interceptConfig: false,
  workspaces: [] as Array<{ id: string; name: string; path: string; branch: string }>,
  mcp: {
    inspectMcpServer: vi.fn(),
    startMcpServer: vi.fn(),
    stopMcpServer: vi.fn(),
    restartMcpServer: vi.fn(),
    healthCheckMcpServer: vi.fn(),
    connectedManagedMcpServers: vi.fn<() => Array<{ serverId: string; workspacePath: string | null; manifestPath: string }>>(() => []),
    connectedSessionMcpServers: vi.fn(),
    resolveHostMcpServerConfiguration: vi.fn(),
    resolveHostMcpServerAsset: vi.fn(),
    listHostMcpTrustedRuntimeProjections: vi.fn(() => [{
      runtimeId: 'hbs.runtime.node.host-v1',
      kind: 'node-runtime',
      displayName: 'HBS Host Node Runtime',
      version: '22.0.0',
      source: 'host-electron-node-development',
      status: 'configured',
    }, {
      runtimeId: 'runtime.native.fixture-v1',
      kind: 'native-executable',
      displayName: 'Fixture Native Runtime',
      version: '1.0.0',
      source: 'main-config',
      status: 'configured',
    }]),
  },
}))

const mcpAsset = Object.freeze({
  id: 'mcp.fixture',
  kind: 'mcp-server' as const,
  schemaVersion: 1 as const,
  version: '1.0.0',
  name: 'Fixture',
  source: 'local' as const,
  scope: 'global' as const,
  enabled: true,
  transport: 'stdio' as const,
  command: 'C:\\fixtures\\node.exe',
  args: ['server.mjs'],
  launch: { kind: 'node-script' as const, scriptArgIndex: 0 as const },
})

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    dialog: { showOpenDialog: mocks.showOpenDialog },
    shell: { openPath: mocks.openPath },
    protocol: {
      handle: (scheme: string, handler: (request: Request) => Promise<Response>) => { mocks.protocolHandlers.set(scheme, handler) },
    },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../../services/persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => mocks.storageRoot,
}))

vi.mock('../browser/headless-browser-handler', () => ({
  registerHeadlessBrowserHandlers: vi.fn(),
}))

vi.mock('../../services/config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/config/config-store')>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) =>
      mocks.interceptConfig ? ({ workspaces: mocks.workspaces } as ReturnType<typeof actual.loadConfig>) : actual.loadConfig(...args),
  }
})

vi.mock('../../services/harness/mcp/mcp-host-asset-registry', () => ({
  resolveHostMcpServerConfiguration: mocks.mcp.resolveHostMcpServerConfiguration,
  resolveHostMcpServerAsset: mocks.mcp.resolveHostMcpServerAsset,
  resolveHostMcpServerToolBinding: mocks.mcp.resolveHostMcpServerAsset,
  revalidateHostMcpServerToolBinding: () => true,
  createHostMcpAssetProvenance: () => ({
    manifestPath: 'C:\\app\\assets.json',
    contentHash: 'content-hash',
    scope: 'global',
    processDefinitionDigest: 'process-digest',
  }),
}))

vi.mock('../../services/tools/mcp/mcp-server-inspector', () => ({
  inspectMcpServer: mocks.mcp.inspectMcpServer,
}))

vi.mock('../../services/tools/mcp/mcp-trusted-runtime-authority', () => ({
  listHostMcpTrustedRuntimeProjections: mocks.mcp.listHostMcpTrustedRuntimeProjections,
}))

vi.mock('../../services/tools/mcp/mcp-server-lifecycle', () => ({
  connectedManagedMcpServers: mocks.mcp.connectedManagedMcpServers,
  createMcpServerRuntimeFingerprint: () => 'fingerprint',
  getMcpServerRuntime: () => ({ serverId: mcpAsset.id, status: 'stopped' }),
  healthCheckMcpServer: mocks.mcp.healthCheckMcpServer,
  listMcpServerRuntimes: () => [],
  restartMcpServer: mocks.mcp.restartMcpServer,
  startMcpServer: mocks.mcp.startMcpServer,
  stopMcpServer: mocks.mcp.stopMcpServer,
  subscribeMcpServerRuntimeSnapshots: () => () => undefined,
}))

vi.mock('../../services/tools/mcp/mcp-session-connections', () => ({
  connectedSessionMcpServers: mocks.mcp.connectedSessionMcpServers,
  subscribeSessionMcpConnectionChanges: () => () => undefined,
}))

import { registerExtensionsHandlers } from './extensions-handler'
import { registerMcpHandlers } from './mcp-handler'
import {
  MCP_RUNTIME_BROADCAST_STATE_MAX_ENTRIES,
  MCP_RUNTIME_BROADCAST_STATE_TTL_MS,
  McpRuntimeBroadcastCoalescer,
} from './mcp-runtime-broadcast-coalescer'

const appUrl = 'http://127.0.0.1:5173/'
const pinnedLocation = { kind: 'development-origin' as const, origin: 'http://127.0.0.1:5173' }

function createPinnedWindow() {
  const frame = { url: appUrl, framesInSubtree: [] }
  const webContents = Object.assign(new EventEmitter(), { id: 42, isDestroyed: () => false, mainFrame: frame, getURL: () => frame.url, send: vi.fn() })
  const window = { isDestroyed: () => false, webContents }
  const event = { sender: webContents, senderFrame: frame }
  const subframe = { sender: webContents, senderFrame: { url: appUrl } }
  const foreign = { sender: {}, senderFrame: frame }
  return { frame, webContents, window, event, subframe, foreign }
}

function getHandler(channel: string): AnyHandler {
  const listener = electronHarness.ipcHandlers.get(channel)
  if (!listener) throw new Error(`Missing IPC handler: ${channel}`)
  return listener
}

describe('extension management IPC', () => {
  const artifactsParent = path.resolve('.tmp/test-artifacts')
  const artifacts = path.join(artifactsParent, `extensions-ipc-${randomUUID()}`)
  let pinned: ReturnType<typeof createPinnedWindow>

  const call = (channel: string, payload?: unknown, sender: unknown = pinned.event) => getHandler(channel)(sender, payload)

  async function installFixture(contributes: Partial<ExtensionContributions> = {}) {
    const source = path.join(artifacts, `managed-${randomUUID()}`)
    const manifest = { schemaVersion: 1, id: 'community.managed', name: 'Managed notes', version: '1', contributes: { apps: [{ id: 'notes', title: 'Notes', entry: 'index.html' }], ...contributes } }
    await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
    await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify(manifest))
    await fs.writeFile(path.join(source, 'index.html'), '<p>Version one</p>')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    const result = await call(EXTENSION_CHANNELS.installFromPicker) as ExtensionInstallResult
    if (!result.ok || result.value.status !== 'installed') throw new Error('Fixture installation failed')
    return { source, manifest, extension: result.value.extension, extensionId: result.value.extension.id }
  }

  beforeAll(async () => { await fs.mkdir(artifacts, { recursive: true }) })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.interceptConfig = false
    electronHarness.resetIpcState()
    mocks.protocolHandlers.clear()
    mocks.storageRoot = path.join(artifacts, randomUUID())
    pinned = createPinnedWindow()
    mocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    registerExtensionsHandlers(() => pinned.window as never, pinnedLocation)
    vi.spyOn(marketplaceModeration, 'refresh').mockResolvedValue()
    vi.spyOn(catalogServices, 'getActiveMarketplaceCatalogEntries').mockReturnValue(PLUGIN_MARKETPLACE_CATALOG.map(entry =>
      entry.source.kind === 'mcp-stdio' ? { ...entry, source: {
        ...entry.source, args: entry.source.args.map(arg => arg.replace('@latest', '@1.2.3')),
      } } : entry))
  })

  afterEach(() => { vi.restoreAllMocks() })

  afterAll(async () => {
    if (path.dirname(artifacts) !== artifactsParent) throw new Error('Unexpected test artifact target')
    await fs.rm(artifacts, { recursive: true, force: true })
  })

  it('retires plugin documents on each main document loss, including a reload during open', async () => {
    const { bindLiveMediaWindow } = await import('../runtime/live-video-grant')
    const { getExtensionManager } = await import('../../services/extensions/extension-manager-instance')
    const contents = pinned.webContents
    bindLiveMediaWindow(contents as unknown as Electron.WebContents, vi.fn())
    const { extensionId } = await installFixture()
    const open = () => call(EXTENSION_CHANNELS.readAppDocument, { extensionId, appId: 'notes' })
    const manager = getExtensionManager()
    const retire = vi.spyOn(manager, 'retireAppDocuments')
    const reload = () => contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    const first = await open() as { ok: boolean; value: { url: string } }
    expect(first.ok).toBe(true)
    const closed = vi.fn()
    manager.onAppDocumentClosed(first.value.url, closed)
    contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    contents.emit('blur')
    expect(retire).not.toHaveBeenCalled()
    const pending = open()
    reload()
    expect(retire).toHaveBeenCalledOnce()
    await retire.mock.results[0]?.value
    expect(closed).toHaveBeenCalledOnce()
    expect(await pending).toMatchObject({ ok: false })
    expect(await open()).toMatchObject({ ok: true })
    contents.emit('render-process-gone')
    expect(retire).toHaveBeenCalledTimes(2)
    await retire.mock.results[1]?.value
    contents.emit('destroyed')
    expect(retire).toHaveBeenCalledTimes(2)
  })

  it('accepts command trust only from the pinned main frame for the exact displayed command', async () => {
    const { extension, extensionId } = await installFixture({
      hooks: [{ type: 'command', id: 'report', name: 'Report', event: 'TurnEnd', command: 'echo report' }],
      settings: [{ id: 'hookTrust', label: 'Example setting', type: 'boolean', default: false }],
    })
    const trust = extension.hookTrust!.report
    const request = { extensionId, generation: extension.generation ?? 0, hookId: 'report', commandDigest: trust.commandDigest, trusted: true }
    expect(trust.trusted).toBe(false)
    for (const sender of [pinned.subframe, pinned.foreign]) {
      expect(await call(EXTENSION_CHANNELS.setHookTrust, request, sender)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    }
    pinned.frame.url = 'https://foreign.invalid/'
    expect(await call(EXTENSION_CHANNELS.setHookTrust, request)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    pinned.frame.url = appUrl
    expect(await call(EXTENSION_CHANNELS.setHookTrust, { ...request, commandDigest: 'stale' })).toMatchObject({ ok: false })
    expect(await call(EXTENSION_CHANNELS.setHookTrust, { ...request, generation: request.generation + 1 })).toMatchObject({ ok: false })
    expect(await call(EXTENSION_CHANNELS.updateSetting, { extensionId, settingId: 'hookTrust', value: true }))
      .toMatchObject({ ok: true, value: { settings: { hookTrust: true }, hookTrust: { report: { trusted: false } } } })
    expect(() => parsePluginManagementRequest({ action: 'set_hook_trust', ...request })).toThrow()
    expect(() => parsePluginManagementRequest({ action: 'set_enabled', installationId: extensionId, enabled: true, trusted: true })).toThrow()
    expect(() => parseAgentManagementRequest({ action: 'save', target: 'hook', id: 'report', hook: { trusted: true, commandDigest: trust.commandDigest } })).toThrow()
    expect(await call(EXTENSION_CHANNELS.setHookTrust, request)).toMatchObject({ ok: true, value: { hookTrust: { report: { ...trust, trusted: true } } } })
    expect(await call(EXTENSION_CHANNELS.setHookTrust, { ...request, trusted: false })).toMatchObject({ ok: true, value: { hookTrust: { report: { ...trust, trusted: false } } } })
  })

  it('routes a user-selected remote package through the existing plugin owner and rejects local paths and untrusted frames', async () => {
    const execute = vi.fn(async (_request, context) => {
      context.assertCurrent()
      expect(await context.approve([], false)).toEqual({ approved: true })
      return { status: 'completed', saved: true, installations: [] }
    })
    const owner = vi.spyOn(pluginManagement, 'currentPluginManagementService').mockReturnValue({ execute } as unknown as pluginManagement.PluginManagementService)
    try {
      const source = { kind: 'github', repository: 'owner/repo', ref: 'v1', subdirectory: 'plugins/example' }
      expect(await call(EXTENSION_CHANNELS.installFromSource, source, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
      expect(await call(EXTENSION_CHANNELS.installFromSource, { kind: 'local', path: 'C:/other' })).toMatchObject({ ok: false })
      expect(execute).not.toHaveBeenCalled()
      expect(await call(EXTENSION_CHANNELS.installFromSource, source)).toMatchObject({ ok: true, value: { status: 'completed' } })
      expect(execute).toHaveBeenCalledExactlyOnceWith({ action: 'install', source }, expect.objectContaining({ sessionId: '' }))
      expect(await call(EXTENSION_CHANNELS.installFromSource, { source, plugin: 'document-skills' })).toMatchObject({ ok: true, value: { status: 'completed' } })
      expect(execute).toHaveBeenLastCalledWith({ action: 'install', source, plugin: 'document-skills' }, expect.objectContaining({ sessionId: '' }))
      expect(await call(EXTENSION_CHANNELS.updateFromSource, { extensionId: 'ext-1', ref: 'main' })).toMatchObject({ ok: true, value: { status: 'completed' } })
      expect(execute).toHaveBeenLastCalledWith({ action: 'update', installationId: 'ext-1', ref: 'main' }, expect.objectContaining({ sessionId: '' }))
    } finally { owner.mockRestore() }
  })

  it('exposes update phases and rejects overlapping checks or installs for the same plugin only', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const execute = vi.fn(async (request, context) => {
      if (request.installationId === 'notion') await pending
      await context.approve([], false)
      expect(await call(EXTENSION_CHANNELS.remoteUpdatesRead)).toMatchObject({
        value: { activeUpdates: expect.arrayContaining([{ extensionId: request.installationId, phase: 'installing' }]) },
      })
      return { status: 'completed', saved: true }
    })
    const owner = vi.spyOn(pluginManagement, 'currentPluginManagementService').mockReturnValue({ execute } as unknown as pluginManagement.PluginManagementService)
    try {
      const payload = { extensionId: 'notion' }
      const initial = call(EXTENSION_CHANNELS.updateFromSource, payload)
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
      expect(await call(EXTENSION_CHANNELS.remoteUpdatesRead)).toMatchObject({
        value: { activeUpdates: [{ extensionId: 'notion', phase: 'preparing' }] },
      })
      expect(await call(EXTENSION_CHANNELS.updateFromSource, payload)).toMatchObject({ ok: false })
      expect(await call(EXTENSION_CHANNELS.checkRemoteUpdate, payload)).toMatchObject({ ok: false })
      expect(await call(EXTENSION_CHANNELS.updateFromSource, { extensionId: 'other' })).toMatchObject({ ok: true })
      finish()
      expect(await initial).toMatchObject({ ok: true })
      expect(execute).toHaveBeenCalledTimes(2)
      expect(await call(EXTENSION_CHANNELS.remoteUpdatesRead)).toMatchObject({ value: { activeUpdates: [] } })
    } finally {
      finish()
      owner.mockRestore()
    }
  })

  it('installs Host-verified standard stdio MCP catalog entries without remote fetches and rejects unknown or untrusted requests', async () => {
    expect(await call(EXTENSION_CHANNELS.installCatalogMcp, { catalogId: 'chrome-devtools-mcp' }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(EXTENSION_CHANNELS.installCatalogMcp, { catalogId: 'non-existent-entry' })).toMatchObject({ ok: false })
    expect(await call(EXTENSION_CHANNELS.installCatalogMcp, { catalogId: 'linear' })).toMatchObject({ ok: false })

    for (const [catalogId, name] of [['chrome-devtools-mcp', 'Chrome DevTools'], ['codegraph', 'CodeGraph'], ['playwright-mcp', 'Playwright']] as const) {
      expect(await call(EXTENSION_CHANNELS.installCatalogMcp, { catalogId })).toMatchObject({
        ok: true,
        value: {
          status: 'completed',
          saved: true,
          installation: { packageId: catalogId, name, enabled: true, components: { mcp: true, skills: 0, apps: 0, themes: 0 } },
          verification: { installed: true, integrity: 'verified', mcpServers: [expect.objectContaining({ enabled: true })] },
        },
      })
    }
    expect(await call(EXTENSION_CHANNELS.installCatalogMcp, { catalogId: 'chrome-devtools-mcp' })).toMatchObject({
      ok: true, value: { status: 'completed', saved: false, installation: { packageId: 'chrome-devtools-mcp' } },
    })
  })

  it('rejects extension subframes and foreign senders before opening a picker or accessing storage', async () => {
    expect(await call(EXTENSION_CHANNELS.installFromPicker, undefined, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(EXTENSION_CHANNELS.updateFromPicker, { extensionId: 'forged' }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(EXTENSION_CHANNELS.associateSourceFromPicker, { extensionId: 'forged' }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(EXTENSION_CHANNELS.list, undefined, pinned.foreign)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    pinned.frame.url = 'https://example.invalid/'
    expect(await call(EXTENSION_CHANNELS.list)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(mocks.showOpenDialog).not.toHaveBeenCalled()
  })

  it('projects installed workbench packages through legacy shortcuts and rejects extension frames', async () => {
    expect(await call(BUILTIN_MODULE_CHANNELS.read)).toMatchObject({ ok: true, value: { modules: { browser: false, diff: false, terminal: false } } })
    const source = path.join(artifacts, `browser-${randomUUID()}`)
    await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
    await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({
      schemaVersion: 1, id: 'hbs.browser', name: 'Browser', version: '1',
      contributes: { apps: [{ id: 'browser', title: 'Browser', entry: 'index.html', requirements: [{ capability: 'browserV1', access: 'read-write' }] }] },
    }))
    await fs.writeFile(path.join(source, 'index.html'), '<p>Browser package</p>')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    expect(await call(EXTENSION_CHANNELS.installFromPicker)).toMatchObject({ ok: true, value: { status: 'installed' } })
    expect(await call(BUILTIN_MODULE_CHANNELS.read)).toMatchObject({ ok: true, value: { modules: { browser: true, diff: false, terminal: false } } })
    expect(await call(BUILTIN_MODULE_CHANNELS.setEnabled, { moduleId: 'browser', enabled: false }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(BUILTIN_MODULE_CHANNELS.setEnabled, { moduleId: 'browser', enabled: false })).toMatchObject({ ok: true, value: { modules: { browser: false, diff: false, terminal: false } } })
    expect(pinned.webContents.send).toHaveBeenCalledWith(BUILTIN_MODULE_CHANNELS.changed, { modules: { browser: false, diff: false, terminal: false } })
    expect(await call(BUILTIN_MODULE_CHANNELS.read)).toMatchObject({ ok: true, value: { modules: { browser: false } } })
  })

  it('installs, updates, persists app data, and associates retained data through native pickers while ignoring forged paths', async () => {
    const source = path.join(artifacts, `source-${randomUUID()}`)
    await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
    const manifest = { schemaVersion: 1, id: 'community.ipc-example', name: 'Installed IPC example', version: '1', contributes: { apps: [{ id: 'counter', title: 'Counter', entry: 'index.html' }] } }
    await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify(manifest))
    await fs.writeFile(path.join(source, 'index.html'), '<h1>Independent app</h1>')
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
    const installed = await call(EXTENSION_CHANNELS.installFromPicker, { sourceDirectory: 'Z:\\forged' }) as { ok: boolean; value: { status: string; extension: { id: string } } }
    expect(installed.ok).toBe(true)
    expect(installed.value.status).toBe('installed')
    expect(mocks.showOpenDialog).toHaveBeenCalledWith(pinned.window, expect.objectContaining({ properties: ['openDirectory'] }))
    const extensionId = installed.value.extension.id
    expect(await call(EXTENSION_CHANNELS.writeAppState, { extensionId, appId: 'counter', state: { counter: 8 } })).toMatchObject({ ok: true, value: { state: { counter: 8 } } })
    expect(await call(EXTENSION_CHANNELS.readAppState, { extensionId, appId: 'counter' })).toMatchObject({ ok: true, value: { state: { counter: 8 } } })
    expect(await call(EXTENSION_CHANNELS.readAppState, { extensionId, appId: 'undeclared' })).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(pinned.webContents.send).toHaveBeenCalledWith(EXTENSION_CHANNELS.changed, expect.objectContaining({ extensions: expect.any(Array) }))

    await call(EXTENSION_CHANNELS.setEnabled, { extensionId, enabled: false })
    await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({ ...manifest, version: '2' }))
    await fs.writeFile(path.join(source, 'index.html'), '<p>Version two</p>')
    expect(await call(EXTENSION_CHANNELS.updateFromPicker, { extensionId, sourceDirectory: 'Z:\\forged' })).toMatchObject({
      ok: true, value: { status: 'updated', extension: { id: extensionId, version: '2', enabled: false, sourceStatus: 'bound' } },
    })
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(pinned.window, expect.objectContaining({ buttonLabel: '更新包', defaultPath: source }))

    await call(EXTENSION_CHANNELS.uninstall, { extensionId })
    const registryPath = path.join(mocks.storageRoot, 'extensions/registry.json')
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'))
    delete registry.installations[0].sourceDirectory
    await fs.writeFile(registryPath, JSON.stringify(registry))
    expect(await call(EXTENSION_CHANNELS.list)).toMatchObject({ ok: true, value: { extensions: [], retained: [{ id: extensionId, sourceStatus: 'unbound' }] } })
    expect(await call(EXTENSION_CHANNELS.installFromPicker)).toMatchObject({ ok: false, error: { code: 'storage_incompatible' } })
    expect(await call(EXTENSION_CHANNELS.associateSourceFromPicker, { extensionId, sourceDirectory: 'Z:\\forged' })).toMatchObject({
      ok: true, value: { status: 'associated', snapshot: { extensions: [], retained: [{ id: extensionId, sourceStatus: 'bound', sourceDirectory: source }] } },
    })
    expect(await call(EXTENSION_CHANNELS.installFromPicker)).toMatchObject({ ok: true, value: { status: 'installed', extension: { id: extensionId, enabled: false } } })
    await call(EXTENSION_CHANNELS.setEnabled, { extensionId, enabled: true })
    expect(await call(EXTENSION_CHANNELS.readAppState, { extensionId, appId: 'counter' })).toMatchObject({ ok: true, value: { state: { counter: 8 } } })
  })

  it.each([
    EXTENSION_CHANNELS.installFromPicker,
    EXTENSION_CHANNELS.updateFromPicker,
    EXTENSION_CHANNELS.associateSourceFromPicker,
  ])('cancels %s and revalidates trust after its picker', async (channel) => {
    const payload = channel === EXTENSION_CHANNELS.installFromPicker ? undefined : { extensionId: (await installFixture()).extensionId }
    mocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    expect(await call(channel, payload)).toEqual({ ok: true, value: { status: 'cancelled' } })
    mocks.showOpenDialog.mockImplementation(async () => {
      pinned.frame.url = 'https://example.invalid/'
      return { canceled: false, filePaths: ['Z:\\never-read'] }
    })
    expect(await call(channel, payload)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
  })

  it('opens a bound local extension source directory through shell.openPath and rejects missing or untrusted calls', async () => {
    const { extensionId, source } = await installFixture()
    mocks.openPath.mockResolvedValue('')
    expect(await call(EXTENSION_CHANNELS.openSourceDirectory, { extensionId }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(mocks.openPath).not.toHaveBeenCalled()
    expect(await call(EXTENSION_CHANNELS.openSourceDirectory, { extensionId })).toMatchObject({ ok: true, value: { path: expect.any(String) } })
    expect(mocks.openPath).toHaveBeenCalledTimes(1)
    await fs.rm(source, { recursive: true, force: true })
    expect(await call(EXTENSION_CHANNELS.openSourceDirectory, { extensionId })).toMatchObject({ ok: false, error: { code: 'invalid_package_path' } })
  })

  it('serves marketplace catalog and remote update snapshots only to the pinned main frame', async () => {
    for (const channel of [
      EXTENSION_CHANNELS.marketplaceRead,
      EXTENSION_CHANNELS.marketplaceRefresh,
      EXTENSION_CHANNELS.remoteUpdatesRead,
      EXTENSION_CHANNELS.remoteUpdatesCheckAll,
    ]) {
      expect(await call(channel, undefined, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    }
    expect(await call(EXTENSION_CHANNELS.marketplaceRead)).toMatchObject({
      ok: true, value: { origin: expect.stringMatching(/^(?:bundled|cache|remote)$/u), entries: expect.any(Array) },
    })
    expect(await call(EXTENSION_CHANNELS.remoteUpdatesRead)).toMatchObject({
      ok: true, value: { checking: false, updates: expect.any(Array), recentAutoUpdates: expect.any(Array) },
    })
  })

  it('configures chrome-devtools-mcp modes via ExtensionManager and rejects non-loopback browserUrl values', async () => {
    expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'status' }, pinned.subframe)).toMatchObject({ ok: false, error: { code: 'untrusted_sender' } })
    expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'status' })).toEqual({
      ok: true, value: { installed: false, enabled: false, mode: 'isolated', connection: { state: 'disabled', verified: false, summary: '未启用' } },
    })

    const autoConnect = await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'configure', mode: 'autoConnect' }) as {
      ok: true; value: { installed: boolean; enabled: boolean; installationId: string; serverId: string; mode: string; connection?: { state: string; verified: boolean } }
    }
    expect(autoConnect).toMatchObject({ ok: true, value: { installed: true, enabled: true, installationId: expect.any(String), serverId: expect.any(String), mode: 'autoConnect', connection: { verified: false } } })
    expect(autoConnect.value.connection?.state).not.toBe('connected')
    const installationId = autoConnect.value.installationId

    expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'configure', mode: 'browserUrl', browserUrl: 'http://127.0.0.1:9222/' })).toMatchObject({
      ok: true, value: { installed: true, enabled: true, installationId, mode: 'browserUrl', browserUrl: 'http://127.0.0.1:9222', connection: { verified: false } },
    })
    expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'configure', mode: 'isolated', enabled: false })).toMatchObject({
      ok: true, value: { installed: true, enabled: false, installationId, mode: 'isolated', connection: { state: 'disabled', verified: false } },
    })
    expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'test' })).toMatchObject({
      ok: true, value: { installed: true, enabled: false, connection: { state: 'disabled', verified: false } },
    })

    for (const invalidUrl of [
      'https://127.0.0.1:9222', 'http://example.com:9222', 'http://127.0.0.1:9222/json',
      'http://127.0.0.1:9222?debug=1', 'http://127.0.0.1:9222#hash', 'http://user:pass@127.0.0.1:9222',
      'http://127.0.0.1', 'http://127.0.0.1:70000', '',
    ]) {
      expect(await call(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, { action: 'configure', mode: 'browserUrl', browserUrl: invalidUrl }))
        .toMatchObject({ ok: false, error: { code: 'invalid_manifest' } })
    }
  })
})

describe('MCP persistent lifecycle IPC', () => {
  let pinned: ReturnType<typeof createPinnedWindow>

  beforeEach(() => {
    vi.clearAllMocks()
    electronHarness.resetIpcState()
    mocks.interceptConfig = true
    mocks.workspaces = []
    pinned = createPinnedWindow()
    mocks.mcp.connectedManagedMcpServers.mockReturnValue([])
    mocks.mcp.connectedSessionMcpServers.mockReturnValue([])
    mocks.mcp.resolveHostMcpServerAsset.mockReturnValue({
      asset: mcpAsset,
      workspacePath: null,
      manifestPath: 'C:\\app\\assets.json',
      contentHash: 'content-hash',
      scope: 'global',
      processDefinitionDigest: 'process-digest',
    })
    mocks.mcp.startMcpServer.mockResolvedValue({ serverId: mcpAsset.id, ok: true, status: 'running' })
    mocks.mcp.restartMcpServer.mockResolvedValue({ serverId: mcpAsset.id, ok: true, status: 'running' })
    mocks.mcp.healthCheckMcpServer.mockResolvedValue({ serverId: mcpAsset.id, ok: true, status: 'running' })
    registerMcpHandlers(() => pinned.window as never, pinnedLocation)
    mocks.mcp.connectedManagedMcpServers.mockClear()
    mocks.mcp.connectedSessionMcpServers.mockClear()
  })

  afterEach(() => {
    mocks.interceptConfig = false
  })

  it('counts current enabled connections once for the session and selected workspace without probing a server', () => {
    const workspacePath = path.resolve('workspace-a'), otherWorkspace = path.resolve('workspace-b')
    const held = (serverId: string, owner: string | null = null) => ({ serverId, workspacePath: owner, manifestPath: serverId + '.json' })
    mocks.mcp.connectedManagedMcpServers.mockReturnValue([
      held('shared'), held('manual', workspacePath), held('other-workspace', otherWorkspace), held('replaced'), held('absent'),
    ])
    mocks.mcp.connectedSessionMcpServers.mockImplementation((session) => session === 'active' ? [held('shared'), held('session'), held('disabled')] : [])
    mocks.mcp.resolveHostMcpServerConfiguration.mockImplementation((item) => {
      if (item.serverId === 'absent') throw new Error('mcp_host_asset_not_found')
      return { manifestPath: item.serverId === 'replaced' ? 'replacement.json' : item.manifestPath, asset: { enabled: item.serverId !== 'disabled' } }
    })
    const count = getHandler('mcp:connected-count')
    expect(count(pinned.event, { sessionId: 'active', workspacePath })).toBe(3)
    expect(count(pinned.event, { sessionId: 'other' })).toBe(1)
    expect(mocks.mcp.resolveHostMcpServerConfiguration.mock.calls.flat().some((item) => item.serverId === 'other-workspace')).toBe(false)
    expect(mocks.mcp.inspectMcpServer).not.toHaveBeenCalled()
    expect(mocks.mcp.startMcpServer).not.toHaveBeenCalled()
    expect(mocks.mcp.healthCheckMcpServer).not.toHaveBeenCalled()
  })

  it('checks the pinned frame and rejects invalid or unavailable count inputs before returning telemetry', () => {
    const count = getHandler('mcp:connected-count')
    expect(() => count(pinned.foreign, { sessionId: 'known' })).toThrow('sender_untrusted')
    expect(() => count(pinned.event, { sessionId: ' ' })).toThrow('mcp_session_id_required')
    expect(() => count(pinned.event, { sessionId: 'known', workspacePath: {} })).toThrow('mcp_workspace_path_invalid')
    expect(mocks.mcp.connectedManagedMcpServers).not.toHaveBeenCalled()
    expect(mocks.mcp.connectedSessionMcpServers).not.toHaveBeenCalled()
    mocks.mcp.connectedSessionMcpServers.mockReturnValue([{ serverId: 'live', workspacePath: null }])
    mocks.mcp.resolveHostMcpServerConfiguration.mockImplementationOnce(() => { throw new Error('configuration-unreadable') })
    expect(() => count(pinned.event, { sessionId: 'known' })).toThrow('configuration-unreadable')
  })

  it('routes held-instance stops without launch-binding and rejects unregistered workspaces', async () => {
    mocks.mcp.resolveHostMcpServerAsset.mockImplementationOnce(() => { throw new Error('new credential unavailable') })
    await getHandler('mcp:stop-server')(pinned.event, {
      serverId: mcpAsset.id, runtimeInstanceId: 'host-held-instance', workspacePath: null,
    })
    expect(mocks.mcp.resolveHostMcpServerAsset).not.toHaveBeenCalled()
    expect(mocks.mcp.stopMcpServer).toHaveBeenCalledWith(mcpAsset.id, {
      expectedRuntimeInstanceId: 'host-held-instance', expectedWorkspacePath: null,
    })
    await expect(getHandler('mcp:stop-server')(pinned.event, { serverId: mcpAsset.id }))
      .rejects.toThrow('new credential unavailable')

    mocks.mcp.stopMcpServer.mockClear()
    await expect(getHandler('mcp:stop-server')(pinned.event, {
      serverId: mcpAsset.id, runtimeInstanceId: 'host-held-instance', workspacePath: 'D:\\unregistered',
    })).rejects.toThrow('mcp_workspace_not_registered_or_identity_unavailable')
    expect(mocks.mcp.stopMcpServer).not.toHaveBeenCalled()
  })

  it('routes Start, Restart, and Health Check to managed lifecycle with Host provenance and ignores renderer process fields', async () => {
    await expect(getHandler('mcp:start-server')(pinned.event, {
      serverId: mcpAsset.id, discoverCapabilities: true, timeoutMs: 90_000,
      command: 'C:\\attacker\\node.exe', args: ['attacker.mjs'], launch: { kind: 'node-script', scriptArgIndex: 0 }, env: { NODE_OPTIONS: '--require attacker.mjs' },
    })).resolves.toMatchObject({ status: 'running' })
    await expect(getHandler('mcp:restart-server')(pinned.event, { serverId: mcpAsset.id, timeoutMs: 15 * 60_000 })).resolves.toMatchObject({ status: 'running' })
    await expect(getHandler('mcp:health-check-server')(pinned.event, { serverId: mcpAsset.id })).resolves.toMatchObject({ status: 'running' })

    expect(mocks.mcp.inspectMcpServer).not.toHaveBeenCalled()
    expect(mocks.mcp.resolveHostMcpServerAsset).toHaveBeenCalledWith({ serverId: mcpAsset.id, workspacePath: null })
    expect(mocks.mcp.startMcpServer).toHaveBeenCalledWith(mcpAsset, expect.objectContaining({
      workspacePath: null, discoverCapabilities: true, timeoutMs: 90_000,
      hostAssetProvenance: expect.objectContaining({ processDefinitionDigest: 'process-digest' }),
    }))
    expect(mocks.mcp.restartMcpServer).toHaveBeenCalledWith(mcpAsset, expect.objectContaining({
      workspacePath: null, timeoutMs: 15 * 60_000,
      hostAssetProvenance: expect.objectContaining({ processDefinitionDigest: 'process-digest' }),
    }))
    expect(mocks.mcp.healthCheckMcpServer).toHaveBeenCalledWith(mcpAsset.id, {
      timeoutMs: undefined, expectedFingerprint: 'fingerprint', currentAsset: mcpAsset,
    })
  })

  it('requires live canonical registered workspaces, blocks reparse aliases, and fails closed on workspace-owned processes', async () => {
    const artifactsRoot = path.join(process.cwd(), '.tmp', 'test-artifacts')
    mkdirSync(artifactsRoot, { recursive: true })
    const runRoot = mkdtempSync(path.join(artifactsRoot, 'mcp-handler-workspace-'))
    const workspaceRoot = path.join(runRoot, 'workspace')
    const targetRoot = path.join(runRoot, 'target')
    const aliasRoot = path.join(runRoot, 'alias')
    mkdirSync(workspaceRoot)
    mkdirSync(targetRoot)
    symlinkSync(targetRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
    mocks.workspaces = [
      { id: 'workspace-1', name: 'Workspace', path: workspaceRoot, branch: 'main' },
      { id: 'workspace-alias', name: 'Alias', path: aliasRoot, branch: 'main' },
    ]
    try {
      await getHandler('mcp:inspect-server')(pinned.event, { serverId: mcpAsset.id, workspacePath: workspaceRoot })
      expect(mocks.mcp.resolveHostMcpServerAsset).toHaveBeenCalledWith({ serverId: mcpAsset.id, workspacePath: path.resolve(workspaceRoot) })

      mocks.mcp.resolveHostMcpServerAsset.mockReturnValueOnce({
        asset: mcpAsset, workspacePath: workspaceRoot, manifestPath: path.join(workspaceRoot, '.hongbaoshu', 'assets.json'),
        contentHash: 'workspace-content-hash', scope: 'workspace', processDefinitionDigest: 'workspace-process-digest',
      })
      await expect(getHandler('mcp:start-server')(pinned.event, { serverId: mcpAsset.id, workspacePath: workspaceRoot }))
        .rejects.toThrow('mcp_workspace_process_sandbox_unavailable')
      expect(mocks.mcp.startMcpServer).not.toHaveBeenCalled()

      mocks.mcp.resolveHostMcpServerAsset.mockClear()
      await expect(getHandler('mcp:inspect-server')(pinned.event, { serverId: mcpAsset.id, workspacePath: aliasRoot }))
        .rejects.toThrow('mcp_workspace_not_registered_or_identity_unavailable')
      expect(mocks.mcp.resolveHostMcpServerAsset).not.toHaveBeenCalled()

      rmSync(workspaceRoot, { recursive: true })
      await expect(getHandler('mcp:inspect-server')(pinned.event, { serverId: mcpAsset.id, workspacePath: workspaceRoot }))
        .rejects.toThrow('mcp_workspace_not_registered_or_identity_unavailable')
    } finally {
      rmSync(runRoot, { recursive: true, force: true })
    }
  })

  it('rejects untrusted composer calls and projects only opaque trusted Runtime IDs', async () => {
    const composer = getHandler('mcp:composer')
    await expect(Promise.resolve().then(() => composer(pinned.foreign, { type: 'servers', sessionId: null, workspacePath: null }))).rejects.toThrow('sender_untrusted')
    await expect(composer(pinned.event, {
      type: 'prompt', name: 'review', args: { unsafe: 1 }, serverId: 'demo',
      operationId: 'a', sessionId: null, workspacePath: null, revision: 'a'.repeat(64), promptRevision: 'a'.repeat(64),
    })).rejects.toThrow('invalid')
    expect(mocks.mcp.inspectMcpServer).not.toHaveBeenCalled()

    const projected = await getHandler('mcp:list-trusted-runtimes')(pinned.event, {
      runtimeId: 'runtime.attacker.injected', executablePath: 'C:\\attacker\\node.exe', sha256: 'attacker-self-asserted',
    }) as object[]
    expect(projected).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtimeId: 'hbs.runtime.node.host-v1', status: 'configured' }),
      expect.objectContaining({ runtimeId: 'runtime.native.fixture-v1', kind: 'native-executable', status: 'configured' }),
    ]))
    for (const runtime of projected) {
      expect(runtime).not.toHaveProperty('executablePath')
      expect(runtime).not.toHaveProperty('executableIdentity')
      expect(runtime).not.toHaveProperty('provenanceDigest')
      expect(runtime).not.toHaveProperty('sourceBinding')
    }
  })
})

describe('MCP runtime broadcast coalescer lifecycle', () => {
  function runtimeSnapshot(serverId: string): McpServerRuntimeSnapshot {
    return {
      serverId, status: 'running', ok: true, restartCount: 0,
      instructions: '{"resource":"docs://guide"}\n' + 'x'.repeat(80_000),
      discoveredTools: [{ name: 'tool' }], discoveredResources: [], discoveredPrompts: [], logs: [],
    }
  }

  it('bounds 300+ retained server states without dropping pending broadcasts', () => {
    const coalescer = new McpRuntimeBroadcastCoalescer()
    const snapshots = Array.from({ length: MCP_RUNTIME_BROADCAST_STATE_MAX_ENTRIES + 64 }, (_, index) => runtimeSnapshot(`server-${index}`))
    snapshots.forEach((snapshot) => coalescer.queue(snapshot, 1_000))
    expect(coalescer.stats()).toEqual({ pending: snapshots.length, retained: MCP_RUNTIME_BROADCAST_STATE_MAX_ENTRIES })
    expect(coalescer.drain()).toHaveLength(snapshots.length)
    coalescer.queue(snapshots[0]!, 2_000)
    expect(coalescer.drain()[0]).not.toHaveProperty('capabilitiesOmitted')
    coalescer.queue(snapshots.at(-1)!, 2_000)
    expect(coalescer.drain()[0]).toHaveProperty('capabilitiesOmitted', true)
  })

  it('expires completed dedupe state, resets on shutdown, and omits unchanged instructions from log churn', () => {
    const coalescer = new McpRuntimeBroadcastCoalescer()
    const snapshot = runtimeSnapshot('server-expiring')
    coalescer.queue(snapshot, 1_000)
    expect(coalescer.drain()[0]).toMatchObject({ instructions: snapshot.instructions })

    coalescer.queue({ ...snapshot, logs: [{ id: 'log-1', timestamp: '2026-08-31T00:00:00.000Z', stream: 'system', message: 'health check' }] }, 2_000)
    const lightweight = coalescer.drain()[0]
    expect(lightweight).toHaveProperty('capabilitiesOmitted', true)
    expect(lightweight).not.toHaveProperty('instructions')

    const changed = `${snapshot.instructions} changed`
    coalescer.queue({ ...snapshot, instructions: changed }, 3_000)
    expect(coalescer.drain()[0]).toMatchObject({ instructions: changed })

    coalescer.queue(snapshot, 3_000 + MCP_RUNTIME_BROADCAST_STATE_TTL_MS + 1)
    expect(coalescer.drain()[0]).not.toHaveProperty('capabilitiesOmitted')
    coalescer.queue(snapshot, 4_000 + MCP_RUNTIME_BROADCAST_STATE_TTL_MS)
    coalescer.reset()
    expect(coalescer.stats()).toEqual({ pending: 0, retained: 0 })
  })
})
