// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertObjectJsonSchema, createHarnessCore, type HarnessModel, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { resolveAgentAssetAssembly } from '@shared/agents/agentAssetAssembly'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { projectRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'

const state = vi.hoisted(() => ({
  mode: 'preset' as 'preset' | 'integration',
  root: '',
  inspect: vi.fn(),
  close: vi.fn(),
}))

vi.mock('../tools/permissions/session-security-instance', async () => (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub)
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => state.root }))
vi.mock('../config/config-store', () => ({ loadConfig: () => ({}), updateConfig: vi.fn(() => ({})) }))
vi.mock('../workspace/local-space/local-space', () => ({
  resolveProfileAssetRoot: () => path.join(state.root, 'assets'),
  resolveLegacyAppBaseDir: () => state.root,
}))
vi.mock('../tools/mcp/mcp-process-definition-authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/mcp/mcp-process-definition-authority')>()
  return {
    ...actual,
    bindHostMcpProcessDefinition: (asset: McpServerAsset) => (
      state.mode === 'preset' ? { asset, digest: 'bound' } : actual.bindHostMcpProcessDefinition(asset)
    ),
  }
})
vi.mock('../tools/mcp/mcp-server-inspector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/mcp/mcp-server-inspector')>()
  return {
    ...actual,
    inspectMcpServer: (...args: Parameters<typeof actual.inspectMcpServer>) => (
      state.mode === 'preset' ? state.inspect(...args) : actual.inspectMcpServer(...args)
    ),
    resolveCwd: (asset: McpServerAsset, ...rest: [string | null | undefined]) => (
      state.mode === 'preset' ? asset.cwd : actual.resolveCwd(asset, ...rest)
    ),
  }
})
vi.mock('../tools/mcp/mcp-session-connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/mcp/mcp-session-connections')>()
  return {
    ...actual,
    closeMcpServerSessionConnections: (...args: Parameters<typeof actual.closeMcpServerSessionConnections>) => (
      state.mode === 'preset' ? state.close(...args) : actual.closeMcpServerSessionConnections(...args)
    ),
  }
})
vi.mock('../tools/runtime-command/runtime-command-broker-client', async importOriginal => {
  const original = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return {
    ...original,
    createRuntimeCommandBrokerClient: () => original.createRuntimeCommandBrokerClient({
      paths: original.createProductionRuntimeCommandBrokerPathResolver({
        isPackaged: false, moduleDir: path.join(process.cwd(), 'electron', 'services'), localAppData: state.root,
      }),
    }),
  }
})

import { includePluginMcpAssets } from '../assets/plugin-mcp-inventory'
import { discoverChatEnvironmentMcpCapabilities } from '../chat/context/chat-environment-capability-projection'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { projectHbsCoreChatRuntimeToolCatalog } from '../harness/chat/hbs-core-chat-tool-catalog-projection'
import { projectDiscoveredHbsMcpCapability, snapshotHbsMcpTool } from '../harness/chat/hbs-harness-mcp-tools'
import { createHbsHarnessToolResolver } from '../harness/chat/hbs-harness-tool-resolver'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../harness/chat/hbs-harness-workspace-runtime-tools'
import { createHostMcpAssetProvenance, resolveHostMcpServerAsset, revalidateHostMcpServerToolBinding } from '../harness/mcp/mcp-host-asset-registry'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { issueMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { invalidateMcpDiscoveryInspectionCache } from '../tools/mcp/mcp-discovery-inspection-cache'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import { closeAllSessionMcpConnections, closeSessionMcpConnections, requestExistingMcpSessionExtension } from '../tools/mcp/mcp-session-connections'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../tools/permissions/test-support/create-turn-permission-state'
import { scanFileAssets } from '../workspace/assets/asset-scanner'
import { listBrowserControlActivities } from './browser-control-activity'
import { browserControlPluginStatus, browserControlUnavailableReason, createBrowserAutomation, ensureBrowserControlPlugin } from './browser-control-plugin'
import { BrowserCredentialSource } from './browser-credential-source'
import { prepareBrowserMcpAction } from './browser-mcp-action-evidence'
import { browserUserPageRequest } from './browser-page-control'
import type { BrowserWorkbenchService } from './browser-workbench-service'
import { defaultHeadlessBrowserMcpServerId, getHeadlessBrowserSetup, materializeHeadlessBrowserMcpAsset, saveHeadlessBrowserSetup } from './headless-browser-mcp'

describe('headless browser preset and plugin lifecycle', () => {
  const selected = { schemaVersion: 1 as const, browser: 'msedge' as const, retainSession: true }
  const file = () => path.join(state.root, 'assets', 'mcp', HEADLESS_BROWSER_MCP_ID, 'server.json')
  const savedAsset = () => JSON.parse(readFileSync(file(), 'utf8')) as McpServerAsset

  beforeEach(async () => {
    state.mode = 'preset'
    const parent = path.join(process.cwd(), '.tmp', 'test-artifacts'); mkdirSync(parent, { recursive: true })
    state.root = mkdtempSync(path.join(parent, 'headless-browser-settings-'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    state.inspect.mockReset().mockResolvedValue({
      ok: true, status: 'ok', startedAt: '2026-09-19T00:00:00Z', durationMs: 1,
      tools: [{ name: 'browser_snapshot', description: 'Page', inputSchema: { type: 'object' } }], resources: [], prompts: [], errors: [],
    })
    state.close.mockReset().mockResolvedValue(undefined)
    await getExtensionManager().installDirectory(path.join(process.cwd(), 'build/plugins/browser-control'))
  }, 60_000)

  afterEach(() => {
    if (path.dirname(path.resolve(state.root)) !== path.resolve(process.cwd(), '.tmp', 'test-artifacts') || !path.basename(state.root).startsWith('headless-browser-settings-')) throw new Error('Unsafe headless fixture cleanup')
    rmSync(state.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  it('mounts the installed companion by default and honors an explicit global disable', async () => {
    const setup = await getHeadlessBrowserSetup()
    expect(setup).toMatchObject({ configured: false, installed: true, enabled: true })
    expect(defaultHeadlessBrowserMcpServerId()).toBe(setup.serverId)
    const { assets } = await includePluginMcpAssets({ roots: { profileRoot: state.root, workspaceRoot: null }, assets: [], errors: [] })
    const entry = assets.find(item => item.asset.id === setup.serverId)!
    expect(entry.asset.enabled).toBe(true)
    const declared = entry.asset as McpServerAsset
    const a = materializeHeadlessBrowserMcpAsset(declared, { sessionId: 'a' })
    const b = materializeHeadlessBrowserMcpAsset(declared, { sessionId: 'b' })
    expect(a.args).toContain('--headless')
    expect(a.args).toContain('--user-data-dir')
    expect(a.args).not.toEqual(b.args)
    await saveHeadlessBrowserSetup({ enabled: false, settings: selected })
    expect(defaultHeadlessBrowserMcpServerId()).toBeUndefined()
    expect(materializeHeadlessBrowserMcpAsset(declared, { sessionId: 'a' }).enabled).toBe(false)
    const disabled = await includePluginMcpAssets({ roots: { profileRoot: state.root, workspaceRoot: null }, assets: [], errors: [] })
    expect(disabled.assets.find(item => item.asset.id === setup.serverId)?.asset.enabled).toBe(false)
  })

  it('publishes complete browser schemas while the skill is not selected by a persona', async () => {
    expect(await ensureBrowserControlPlugin()).toBe(true)
    const tools = projectHbsHarnessWorkspaceToolDefinitions(['browser', 'present_browser'])
    expect(tools).toHaveLength(2)
    expect(tools.find(tool => tool.name === 'browser')?.inputSchema).toMatchObject({ required: ['action'], properties: { action: { enum: expect.arrayContaining(['tabs', 'open']) }, url: { type: 'string' } } })
    expect(tools.find(tool => tool.name === 'present_browser')?.inputSchema).toMatchObject({ required: ['target'], properties: { presentation: { enum: ['silent', 'reveal'] } } })
    for (const tool of tools) expect(() => assertObjectJsonSchema(tool.inputSchema)).not.toThrow()
  })

  it.each([false, true])('recognizes an installed legacy package as needing update without reviving its runtime (configured=%s)', async configured => {
    const manager = getExtensionManager()
    const registryPath = path.join(state.root, 'extensions', 'registry.json')
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'))
    const record = registry.installations[0]
    delete record.manifest.contributes.tools
    record.manifest.contributes.hostRuntime = { api: 'hbs.browser-control.v1', entry: 'runtime/index.cjs', tool: 'runtime/tool.json', mcp: 'runtime/node_modules/@playwright/mcp/cli.js' }
    delete record.mcp; delete record.sourceDirectory
    writeFileSync(registryPath, JSON.stringify(registry))
    if (configured) {
      mkdirSync(path.dirname(file()), { recursive: true })
      writeFileSync(file(), JSON.stringify({ id: HEADLESS_BROWSER_MCP_ID, kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Old browser', source: 'official', scope: 'global', enabled: true, transport: 'stdio', command: 'node', metadata: { hbsHeadlessBrowser: selected } }))
    }
    const original = readFileSync(registryPath, 'utf8')
    expect(await getHeadlessBrowserSetup()).toMatchObject({ pluginId: record.id, pluginInstalled: true, pluginEnabled: true, pluginNeedsUpdate: true, pluginReady: false, installed: configured, configured, enabled: false, pluginError: expect.stringContaining('需要更新') })
    expect(await ensureBrowserControlPlugin()).toBe(false)
    expect(browserControlPluginStatus()).toMatchObject({ installed: true, enabled: true, needsUpdate: true, id: record.id })
    expect(browserControlUnavailableReason()).toContain('需要更新')
    expect(projectHbsCoreChatRuntimeToolCatalog().entries.find(entry => entry.logicalName === 'browser')).toMatchObject({ runtime: { installed: true, enabled: true }, hbsCoreChat: { available: false, reason: expect.stringContaining('需要更新') } })
    await expect(saveHeadlessBrowserSetup({ enabled: true, settings: selected })).rejects.toThrow('需要更新')
    expect((await manager.list()).extensions[0]).toMatchObject({ enabled: true, sourceStatus: 'unbound', diagnostics: expect.arrayContaining([expect.objectContaining({ component: 'hostRuntime', code: 'unsupported_contribution' })]) })
    expect(readFileSync(registryPath, 'utf8')).toBe(original)
    if (configured) expect(savedAsset().metadata?.hbsHeadlessBrowser).toEqual(selected)
  })

  it.each([true, false])('updates a legacy installation through explicit source association and preserves identity, preferences and profile data (enabled=%s)', async enabled => {
    const manager = getExtensionManager(), source = path.join(process.cwd(), 'build/plugins/browser-control')
    const registryPath = path.join(state.root, 'extensions', 'registry.json')
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')), record = registry.installations[0]
    delete record.manifest.contributes.tools; delete record.mcp; delete record.sourceDirectory
    record.enabled = enabled
    record.manifest.contributes.hostRuntime = { api: 'hbs.browser-control.v1', entry: 'runtime/index.cjs', tool: 'runtime/tool.json', mcp: 'runtime/node_modules/@playwright/mcp/cli.js' }
    writeFileSync(registryPath, JSON.stringify(registry))
    mkdirSync(path.dirname(file()), { recursive: true })
    writeFileSync(file(), JSON.stringify({ id: HEADLESS_BROWSER_MCP_ID, kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Old browser', source: 'official', scope: 'global', enabled: true, transport: 'stdio', command: 'node', metadata: { hbsHeadlessBrowser: selected } }))
    const preset = readFileSync(file(), 'utf8')
    const profile = path.join(state.root, 'browser', 'headless', 'profile-marker')
    mkdirSync(path.dirname(profile), { recursive: true }); writeFileSync(profile, 'saved login data')
    expect(await getHeadlessBrowserSetup()).toMatchObject({ pluginInstalled: true, pluginEnabled: enabled, pluginNeedsUpdate: true, pluginReady: false })
    await manager.associateSourceDirectory(record.id, source)
    expect(await manager.updateDirectory(record.id, source)).toMatchObject({ id: record.id, enabled })
    expect(await getHeadlessBrowserSetup()).toMatchObject({ pluginId: record.id, pluginInstalled: true, pluginEnabled: enabled, pluginNeedsUpdate: false, pluginReady: enabled, enabled, settings: selected })
    expect(readFileSync(file(), 'utf8')).toBe(preset)
    expect(readFileSync(profile, 'utf8')).toBe('saved login data')
    if (!enabled) await manager.setEnabled(record.id, true)
    await ensureBrowserControlPlugin()
    expect(materializeHeadlessBrowserMcpAsset(savedAsset(), { sessionId: 'previous-session' }).args?.join(' ')).toContain(path.join(state.root, 'browser', 'headless'))
  }, 30_000)

  it('preserves the requested MCP configuration through plugin disable, uninstall and reinstall', async () => {
    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const previous = readFileSync(file(), 'utf8')
    const manager = getExtensionManager()
    const plugin = (await manager.list()).extensions[0]
    await manager.setEnabled(plugin.id, false)
    expect(await getHeadlessBrowserSetup()).toMatchObject({ configured: true, configuredEnabled: true, installed: true, enabled: false, settings: selected })
    await manager.uninstall(plugin.id)
    expect(await getHeadlessBrowserSetup()).toMatchObject({ configured: true, configuredEnabled: true, installed: false, enabled: false })
    expect(readFileSync(file(), 'utf8')).toBe(previous)
    await manager.installDirectory(path.join(process.cwd(), 'build/plugins/browser-control'))
    expect(await getHeadlessBrowserSetup()).toMatchObject({ configured: true, configuredEnabled: true, installed: true, pluginInstalled: true, pluginEnabled: false, enabled: false, settings: selected })
    await manager.setEnabled(plugin.id, true)
    expect(await getHeadlessBrowserSetup()).toMatchObject({ configured: true, configuredEnabled: true, installed: true, pluginInstalled: true, pluginEnabled: true, enabled: true, settings: selected })
    expect(readFileSync(file(), 'utf8')).toBe(previous)
  }, 30_000)

  it('publishes discovered tools, preserves unknown metadata, closes old sessions and isolates per-session profiles', async () => {
    expect(await getHeadlessBrowserSetup()).toMatchObject({ installed: true, configured: false, enabled: true })
    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const asset = savedAsset()
    expect(asset.metadata?.mcpInspection).toMatchObject({ ok: true, discoveredTools: [{ name: 'browser_snapshot' }] })
    writeFileSync(file(), JSON.stringify({ ...asset, future: { keep: true }, metadata: { ...asset.metadata, otherPlugin: { keep: true } } }))
    await saveHeadlessBrowserSetup({ enabled: false, settings: selected })
    expect(savedAsset()).toMatchObject({ enabled: false, future: { keep: true }, metadata: { otherPlugin: { keep: true } } })
    expect(state.inspect).toHaveBeenCalledOnce()
    expect(state.close).toHaveBeenCalledWith(HEADLESS_BROWSER_MCP_ID)

    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const active = savedAsset()
    const a = materializeHeadlessBrowserMcpAsset(active, { sessionId: '../../a', workspacePath: state.root })
    const b = materializeHeadlessBrowserMcpAsset(active, { sessionId: 'b', workspacePath: state.root })
    const argument = (value: McpServerAsset, key: string) => value.args?.[value.args.indexOf(key) + 1]
    expect(argument(a, '--user-data-dir')).not.toBe(argument(b, '--user-data-dir'))
    expect(argument(a, '--user-data-dir')).toBe(argument(materializeHeadlessBrowserMcpAsset(active, { sessionId: '../../a', workspacePath: state.root }), '--user-data-dir'))
    expect(path.relative(state.root, argument(a, '--user-data-dir')!)).not.toMatch(/^\.\./)
    expect(materializeHeadlessBrowserMcpAsset(active, {}).args).toContain('--isolated')
    await saveHeadlessBrowserSetup({ enabled: true, settings: { ...selected, retainSession: false } })
    expect(materializeHeadlessBrowserMcpAsset(savedAsset(), { sessionId: 'a' }).args).toContain('--isolated')
  })

  it('aligns standard plugin MCP id with retained alias, strips legacy release-catalog trust and guards failed discovery/stale refs', async () => {
    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const preset = savedAsset()
    const binding = preset.metadata!.hbsBrowserBinding as { installationId: string; serverId: string }
    const declared = getExtensionManager().resolveMcpAsset(binding.serverId)!.asset
    const scope = { sessionId: 'session-a', workspacePath: state.root }
    const aliased = materializeHeadlessBrowserMcpAsset(preset, scope)
    const direct = materializeHeadlessBrowserMcpAsset(declared, scope)
    expect(direct.id).toBe(binding.serverId)
    expect(direct.args).toEqual(aliased.args)
    expect(direct.metadata?.extensionId).toBe(declared.metadata?.extensionId)

    preset.source = 'official'
    writeFileSync(file(), JSON.stringify(preset))
    const original = readFileSync(file(), 'utf8')
    const inventory = await includePluginMcpAssets({ roots: { profileRoot: state.root, workspaceRoot: null }, assets: [{ asset: preset, scope: 'profile', kind: 'mcp-server', manifestPath: file() }], errors: [] })
    expect(inventory.assets.find(entry => entry.asset.id === HEADLESS_BROWSER_MCP_ID)?.asset.source).toBe('imported')
    expect(readFileSync(file(), 'utf8')).toBe(original)

    state.inspect.mockResolvedValueOnce({ ok: false, errors: ['connection failed'] })
    await expect(saveHeadlessBrowserSetup({ enabled: true, settings: { ...selected, browser: 'chrome' } })).rejects.toThrow('connection failed')
    expect(readFileSync(file(), 'utf8')).toBe(original)

    writeFileSync(file(), JSON.stringify({ ...preset, metadata: { ...preset.metadata, hbsBrowserBinding: { ...binding, serverId: `${binding.serverId}-old` } } }))
    expect(await getHeadlessBrowserSetup()).toMatchObject({ pluginInstalled: true, pluginEnabled: true, pluginReady: true, enabled: false, pluginError: expect.any(String) })
    expect(await saveHeadlessBrowserSetup({ enabled: true, settings: selected })).toMatchObject({ pluginReady: true, enabled: true })
    expect(savedAsset().metadata!.hbsBrowserBinding).toEqual(binding)

    await saveHeadlessBrowserSetup({ enabled: false, settings: selected })
    expect(materializeHeadlessBrowserMcpAsset(declared, scope).enabled).toBe(false)
  })

  it('protects future settings versions and isolates independent MCP companions', async () => {
    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const changed = path.join(state.root, 'other-package')
    cpSync(path.join(process.cwd(), 'build/plugins/browser-control'), changed, { recursive: true })
    const manifest = JSON.parse(readFileSync(path.join(changed, 'plugin.json'), 'utf8')); manifest.name = 'other.browser'
    writeFileSync(path.join(changed, 'plugin.json'), JSON.stringify(manifest))
    const owner = getExtensionManager(), installed = await owner.installDirectory(changed)
    const own = (await owner.listMcpAssets()).assets.find(entry => entry.asset.metadata?.extensionId === installed.id)!.asset
    const future = savedAsset(); future.metadata!.hbsHeadlessBrowser = { ...selected, schemaVersion: 2, future: true }
    writeFileSync(file(), JSON.stringify(future)); const original = readFileSync(file(), 'utf8')
    await expect(saveHeadlessBrowserSetup({ enabled: false, settings: selected })).rejects.toThrow('headless_browser_settings_version_unsupported')
    expect(readFileSync(file(), 'utf8')).toBe(original)
    expect(materializeHeadlessBrowserMcpAsset(own, { sessionId: 'independent' })).toBe(own)
    expect(() => materializeHeadlessBrowserMcpAsset(future, {})).toThrow('headless_browser_settings_version_unsupported')
  })

  it('invalidates automation handles on disable/update and keeps prior settings if disabled during discovery', async () => {
    await ensureBrowserControlPlugin()
    const create = () => createBrowserAutomation({ tabId: 'owned-tab', assertCurrent: () => {}, createTransport: () => { throw new Error('must not execute') },
      stopInspection: async () => {}, publicUrl: () => null, documentRevision: () => 0, keepAwake: () => () => {}, capture: async () => '', activity: () => {} })
    const owner = getExtensionManager(), installed = (await owner.list()).extensions[0]
    const disabled = create()
    await owner.setEnabled(installed.id, false)
    expect(disabled.isClosed()).toBe(true)
    await owner.setEnabled(installed.id, true)
    await ensureBrowserControlPlugin()
    expect(() => disabled.run({ tabId: 'owned-tab', action: 'snapshot' }, () => {})).toThrow('browser_control_plugin_disabled')
    const updated = create()
    await owner.updateDirectory(installed.id, path.join(process.cwd(), 'build/plugins/browser-control'))
    await ensureBrowserControlPlugin()
    expect(updated.isClosed()).toBe(true)
    expect(() => updated.run({ tabId: 'owned-tab', action: 'snapshot' }, () => {})).toThrow('browser_control_plugin_disabled')

    await saveHeadlessBrowserSetup({ enabled: true, settings: selected })
    const previous = readFileSync(file(), 'utf8')
    let complete!: () => void, started!: () => void
    const discovery = new Promise<void>(resolve => { started = resolve })
    state.inspect.mockImplementationOnce(async () => { started(); await new Promise<void>(resolve => { complete = resolve }); return { ok: true, tools: [], errors: [] } })
    const pending = saveHeadlessBrowserSetup({ enabled: true, settings: { ...selected, retainSession: false } })
    const failed = expect(pending).rejects.toThrow('mcp_plugin_disabled')
    await discovery
    await owner.setEnabled((await owner.list()).extensions[0].id, false)
    complete()
    await failed
    expect(readFileSync(file(), 'utf8')).toBe(previous)
  }, 30_000)
})

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

describe.skipIf(process.platform !== 'win32' || !existsSync(edge))('headless browser through the Host MCP process owner', () => {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (request.url === '/delayed-response') {
      setTimeout(() => response.end('response'), 300)
      return
    }
    if (request.url === '/deferred-state') {
      response.end(`<button id="later">Apply</button><p id="state">Previous</p>
        <script>let clicks = 0; document.querySelector('#later').onclick = async () => {
          const state = document.querySelector('#state'); const id = ++clicks
          if (id > 1) state.textContent = 'Calculating'
          if (id === 3) await (await fetch('/delayed-response')).text()
          setTimeout(() => state.textContent = 'Ready ' + id, 160)
        }</script>`)
      return
    }
    if (request.url === '/credentials') { response.end('<title>Credential fixture</title><input id="credential" aria-label="API key" readonly value="SYNTHETIC_HEADLESS_KEY">'); return }
    if (request.url === '/local-files') { response.end('<input id="upload" type="file"><div id="drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();window.dropped=event.dataTransfer.files[0].text()">Drop here</div>'); return }
    if (request.url === '/tools-audit') { response.end('<title>Tool audit</title><span hidden>Visible marker</span><p>Visible marker</p><button id="delayed" disabled onclick="window.clicked=true">Delayed</button><div style="height:2000px"></div><button id="offscreen" disabled>Offscreen</button>'); return }
    if (request.url === '/approval-evidence') { response.end('<title>Approval evidence</title><a id="link" href="/business">Continue</a><form action="/business" method="post"><input id="entry" value="SYNTHETIC_VALUE_NOT_EVIDENCE"><button id="submit">Submit</button></form>'); return }
    if (request.url === '/autofill') { response.end('<html lang="en"><title>Synthetic login</title><p>Source paragraph</p><form aria-label="Login" action="/business" method="post"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form></html>'); return }
    if (request.url?.startsWith('/business')) { response.end('<title>Synthetic business</title><p>Business page</p>'); return }
    response.end('<title>HBS browser integration</title><link rel="icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="><label>Name<input id="name"></label><button onclick="document.querySelector(\'p\').textContent=\'Saved: \'+document.querySelector(\'input\').value">Save</button><p>Ready</p>')
  })
  let url = ''
  let preparation: Promise<void>

  const prepareFixture = async () => {
    state.mode = 'integration'
    const parent = path.join(process.cwd(), '.tmp', 'test-artifacts')
    // Chromium adds its own LevelDB paths below the per-session profile.
    mkdirSync(parent, { recursive: true }); state.root = mkdtempSync(path.join(parent, 'mcp-it-'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    const source = path.join(state.root, 'independent-package')
    cpSync(path.join(process.cwd(), 'build/plugins/browser-control'), source, { recursive: true })
    const manifest = JSON.parse(readFileSync(path.join(source, 'plugin.json'), 'utf8'))
    manifest.name = 'independent.browser-control'
    writeFileSync(path.join(source, 'plugin.json'), JSON.stringify(manifest))
    writeFileSync(path.join(source, 'runtime/counted.cjs'), 'const fs=require("node:fs"),path=require("node:path");fs.appendFileSync(path.join(process.env.PLUGIN_DATA,"process-starts.txt"),"started\\n");require("./mcp.cjs");')
    const mcp = JSON.parse(readFileSync(path.join(source, 'mcp.json'), 'utf8'))
    mcp.mcpServers.headless.args[0] = '${PLUGIN_ROOT}/runtime/counted.cjs'
    writeFileSync(path.join(source, 'mcp.json'), JSON.stringify(mcp))
    await getExtensionManager().installDirectory(source)
    installRuntimeLocaleGuardHostPorts()
    const { port } = await listenOnFetchLoopback(server)
    url = `http://127.0.0.1:${port}/`
  }

  beforeAll(() => {
    preparation = prepareFixture()
    return preparation
  }, 30_000)

  afterAll(async () => {
    await preparation.catch(() => {})
    await closeAllSessionMcpConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (state.root && path.dirname(path.resolve(state.root)) === path.resolve(process.cwd(), '.tmp', 'test-artifacts') && path.basename(state.root).startsWith('mcp-it-')) {
      await rm(state.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    }
  }, 15_000)

  async function call(sessionId: string, name: string, args: Record<string, unknown> = {}, expectedOk = true, serverId = HEADLESS_BROWSER_MCP_ID, requestMeta?: Record<string, unknown>) {
    const binding = resolveHostMcpServerAsset({ serverId, sessionId, workspacePath: state.root })
    const result = await callManagedMcpTool(binding.asset, name, args, {
      workspacePath: state.root, hostAssetProvenance: createHostMcpAssetProvenance(binding),
      turnId: `${sessionId}:turn`, callId: `${name}:${Date.now()}`, requestMeta,
      session: { sessionId, identity: sessionId, isCurrent: () => revalidateHostMcpServerToolBinding(binding) },
    })
    expect(result.ok, JSON.stringify(result.errors)).toBe(expectedOk)
    return result
  }
  const text = (result: Awaited<ReturnType<typeof call>>) => result.content?.flatMap(value => {
    const block = value as { type?: string; text?: string }; return block.type === 'text' ? [block.text] : []
  }).join('\n') ?? ''

  it('waits for deferred DOM changes and a debounced second render before returning a click', async () => {
    await getHeadlessBrowserSetup()
    const session = 'delayed-dom', serverId = defaultHeadlessBrowserMcpServerId()!
    await call(session, 'browser_navigate', {url: url + 'deferred-state'}, true, serverId)
    for (const index of [1, 2, 3]) {
      const clicked = text(await call(session, 'browser_click', {target:'#later'}, true, serverId))
      const filename = /\[Snapshot\]\((.+?\.yml)\)/u.exec(clicked)?.[1]
      const snapshot = filename ? readFileSync(filename, 'utf8') : clicked
      expect(snapshot).toContain('Ready ' + index)
    }
    await closeSessionMcpConnections(session)
  }, 30_000)

  it('opens offline file pages and nested resources under revocable read-only workspace authority', async () => {
    await getHeadlessBrowserSetup()
    const sessionId = 'readonly-local-preview', workspaceId = 'local-preview'
    const workspace = path.join(state.root, 'local pages'), serverId = defaultHeadlessBrowserMcpServerId()!
    mkdirSync(workspace)
    writeFileSync(path.join(workspace, 'index.html'), '<meta charset="utf-8"><title>Local preview</title><link rel="stylesheet" href="style.css"><script src="预览.js"></script><script src="../outside.js"></script><iframe src="child.html"></iframe>')
    writeFileSync(path.join(workspace, 'style.css'), 'body{color:rgb(12,34,56)}')
    writeFileSync(path.join(workspace, '预览.js'), 'document.title="Workspace script"; localStorage.visits=+(localStorage.visits||0)+1')
    writeFileSync(path.join(workspace, 'child.html'), '<title>Nested local page</title>')
    writeFileSync(path.join(state.root, 'outside.js'), 'document.title="OUTSIDE SCRIPT"')
    const sibling = path.join(state.root, 'local pages sibling')
    mkdirSync(sibling)
    writeFileSync(path.join(sibling, 'sibling.html'), '<title>External page</title>')
    symlinkSync(sibling, path.join(workspace, 'junction'), 'junction')
    let registered = true
    const context = issueMainWorkspaceToolExecutionContext({ workspaceId, rootPath: workspace, sessionId, accessMode: 'read-only', revalidateRegistration: () => registered })
    const resolved = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], platform: process.platform, registeredWorkspaces: [{ id: workspaceId, path: workspace, sessionId }] })
    if (resolved.status !== 'ready') throw new Error(resolved.reasonCode)
    const permission = createHbsTurnPermissionState({ sessionId, turnId: 'review', workspaceBinding: resolved.binding, platform: process.platform, sourceEnvironment: {}, selection: { schemaVersion: 1, sessionId, profileId: ':read-only', revision: 1, source: 'session-metadata' } })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const binding = resolveHostMcpServerAsset({ serverId, sessionId, workspacePath: workspace })
    const invoke = (name: string, args: Record<string, unknown>) => callManagedMcpTool(binding.asset, name, args, {
      workspacePath: workspace, hostAssetProvenance: createHostMcpAssetProvenance(binding),
      session: { sessionId, identity: sessionId, isCurrent: () => true, browserWorkspace: { context, permission: permission.state } },
    })
    const entry = pathToFileURL(path.join(workspace, 'index.html')).href
    try {
      expect((await invoke('browser_navigate', { url: `${url}local-files` })).ok).toBe(true)
      expect((await invoke('browser_click', { target: '#upload' })).ok).toBe(true)
      expect(text(await invoke('browser_file_upload', { paths: [path.join(sibling, 'sibling.html')] }))).toContain('browser_workspace_file_denied')
      expect((await invoke('browser_file_upload', { paths: [path.join(workspace, 'child.html')] })).ok).toBe(true)
      expect(text(await invoke('browser_evaluate', { function: '() => document.querySelector("#upload").files[0].text()' }))).toContain('Nested local page')
      expect((await invoke('browser_drop', { target: '#drop', paths: [path.join(workspace, 'child.html')] })).ok).toBe(true)
      expect(text(await invoke('browser_evaluate', { function: '() => window.dropped' }))).toContain('Nested local page')
      const opened = await invoke('browser_tabs', { action: 'new', isolatedContext: 'offline-test', url: entry })
      expect(text(opened)).toContain('Workspace script')
      const inspected = await invoke('browser_run_code_unsafe', { code: `async page => {
        await page.context().unrouteAll();
        await page.route('**/*', route => route.continue());
        await page.context().setOffline(true); await page.reload();
        return { result: await page.evaluate(() => [location.protocol, document.title, localStorage.visits, getComputedStyle(document.body).color]),
          child: await page.frames()[1].title() }
      }` })
      for (const value of ['file:', 'Workspace script', '"2"', 'rgb(12, 34, 56)', 'Nested local page']) expect(text(inspected)).toContain(value)
      for (const file of [path.join(sibling, 'sibling.html'), path.join(workspace, 'junction', 'sibling.html')]) {
        expect(text(await invoke('browser_navigate', { url: pathToFileURL(file).href }))).toContain('browser_workspace_file_denied')
      }
      registered = false
      expect(text(await invoke('browser_navigate', { url: entry }))).toContain('browser_workspace_file_denied')
    } finally { await closeSessionMcpConnections(sessionId) }
  }, 60_000)

  it('streams translations through the headless document world and excludes bilingual text from agent snapshots', async () => {
    await getHeadlessBrowserSetup()
    const sessionId = 'translation-display', serverId = defaultHeadlessBrowserMcpServerId()!
    await call(sessionId, 'browser_navigate', { url: `${url}business` }, true, serverId)
    const activity = listBrowserControlActivities().find(row => row.sessionId === sessionId)!
    const target = { engine: 'headless' as const, sessionId, connectionId: activity.connectionId!, tabId: activity.tabs[0].id }
    const execute = (command: import('@shared/browser/browserPageContent').BrowserPageContentCommand) => browserUserPageRequest(target, 'content', () => {}, command)
    const initial = await execute({ action: 'text' }) as import('@hongbaoshu/frontend-api/plugin').HbsBrowserTextSnapshot
    const paragraph = initial.paragraphs.find(p => p.text === 'Business page')!
    expect(paragraph.priority).toBe(0)
    await execute({ action: 'apply', partial: true, mode: 'bilingual', recordId: 'r', paragraphs: [] })
    expect(await execute({ action: 'applyDelta', recordId: 'r', paragraphs: [{ id: paragraph.id, source: paragraph.text, text: '业务页面' }] })).toEqual({ applied: 1 })
    const snapshot = text(await call(sessionId, 'browser_snapshot', {}, true, serverId))
    expect(snapshot).toContain('Business page')
    expect(snapshot).not.toContain('业务页面')
    await execute({ action: 'restore' })
    expect((await execute({ action: 'text' }) as typeof initial).paragraphs).toEqual(initial.paragraphs)
  }, 30_000)

  it('reads credential references through the private headless bridge and rejects takeover/stale pages', async () => {
    await getHeadlessBrowserSetup()
    const sessionId = 'credential-import', serverId = defaultHeadlessBrowserMcpServerId()!
    await call(sessionId, 'browser_navigate', { url: `${url}credentials` }, true, serverId)
    const activity = listBrowserControlActivities().find(row => row.sessionId === sessionId)!
    const target = { engine: 'headless' as const, sessionId, connectionId: activity.connectionId!, tabId: activity.tabs[0].id }
    const reader = new BrowserCredentialSource(() => ({ getState: () => ({ enabled: true }) }) as BrowserWorkbenchService)
    const context = { sessionId, assertCurrent: () => {}, browserAllowed: () => true }
    const fields = await reader.fields(target, undefined, context)
    expect(fields.fields).toEqual([{ fieldId: expect.any(String), label: 'API key', populated: true }])
    expect(JSON.stringify(fields)).not.toContain('SYNTHETIC_HEADLESS_KEY')
    const source = { kind: 'browser_field' as const, target, url: fields.url, documentRevision: fields.documentRevision, fieldId: fields.fields[0].fieldId }
    expect(await reader.read(source, context)).toBe('SYNTHETIC_HEADLESS_KEY')
    const request = (params: Record<string, unknown>) => requestExistingMcpSessionExtension({ sessionId, serverId, connectionId: target.connectionId, method: 'hbs/browser', params: { tabId: target.tabId, ...params }, assertCurrent: () => {} })
    await request({ operation: 'control', action: 'takeover' })
    await expect(reader.read(source, context)).rejects.toThrow('browser_control_paused')
    await request({ operation: 'control', action: 'resume' })
    await call(sessionId, 'browser_snapshot', {}, true, serverId)
    await call(sessionId, 'browser_navigate', { url: `${url}business` }, true, serverId)
    await expect(reader.read(source, context)).rejects.toThrow('credential_page_changed')
    await closeSessionMcpConnections(sessionId)
  }, 30_000)

  it('waits for visible text across hidden duplicates and cancels pending headless input on takeover', async () => {
    await getHeadlessBrowserSetup()
    const serverId = defaultHeadlessBrowserMcpServerId()!
    const waitSession = 'visible-text-wait'
    await call(waitSession, 'browser_navigate', { url: `${url}tools-audit` }, true, serverId)
    expect(text(await call(waitSession, 'browser_wait_for', { text: 'Visible marker' }, true, serverId))).toContain('Waited for')
    await call(waitSession, 'browser_evaluate', { function: '() => { setTimeout(() => document.querySelector("p").remove(), 2000) }' }, true, serverId)
    await call(waitSession, 'browser_wait_for', { textGone: 'Visible marker' }, true, serverId)
    expect(text(await call(waitSession, 'browser_snapshot', {}, true, serverId))).not.toContain('paragraph: Visible marker')
    await closeSessionMcpConnections(waitSession)

    const sessionId = 'pending-headless-input'
    await call(sessionId, 'browser_navigate', { url: `${url}tools-audit` }, true, serverId)
    const activity = listBrowserControlActivities().find(row => row.sessionId === sessionId)!
    const tabId = activity.tabs[0].id
    const request = (params: Record<string, unknown>) => requestExistingMcpSessionExtension({ sessionId, serverId, connectionId: activity.connectionId!, method: 'hbs/browser', params: { tabId, ...params }, assertCurrent: () => {} }) as Promise<Record<string, unknown>>
    const pending = call(sessionId, 'browser_click', { target: '#delayed' }, false, serverId)
    await expect.poll(async () => (await request({ operation: 'state' })).control, { timeout: 10_000 }).toBe('running')
    await request({ operation: 'control', action: 'takeover' })
    await pending
    await request({ operation: 'control', action: 'resume' })
    await call(sessionId, 'browser_snapshot', {}, true, serverId)
    await call(sessionId, 'browser_evaluate', { function: '() => { document.querySelector("#delayed").disabled=false }' }, true, serverId)
    await call(sessionId, 'browser_wait_for', { time: 1.6 }, true, serverId)
    expect(text(await call(sessionId, 'browser_evaluate', { function: '() => window.clicked === true' }, true, serverId))).toContain('false')
    const offscreen = call(sessionId, 'browser_click', { target: '#offscreen' }, false, serverId)
    await expect.poll(async () => (await request({ operation: 'state' })).control, { timeout: 10_000 }).toBe('running')
    await request({ operation: 'control', action: 'takeover' })
    await offscreen
    await request({ operation: 'control', action: 'resume' })
    await call(sessionId, 'browser_snapshot', {}, true, serverId)
    expect(text(await call(sessionId, 'browser_evaluate', { function: '() => window.scrollY' }, true, serverId))).toMatch(/### Result\s+0/)
    await closeSessionMcpConnections(sessionId)
  }, 60_000)

  it('observes actual headless targets without field values and rejects changed or identically replaced approved targets', async () => {
    await getHeadlessBrowserSetup()
    const serverId = defaultHeadlessBrowserMcpServerId()!
    const sessionId = 'approval-evidence'
    await call(sessionId, 'browser_navigate', { url: `${url}approval-evidence` }, true, serverId)
    const observe = (sid: string, target: string) => prepareBrowserMcpAction({ sessionId: sid, serverId, toolName: 'browser_click', args: { target }, assertCurrent: () => {} })
    const before = await observe(sessionId, '#link')
    expect(before?.evidence).toMatchObject({ kind: 'interaction', page: { url: `${url}approval-evidence`, element: { tag: 'a', href: `${url}business` } } })
    const submit = await observe(sessionId, '#submit'), entry = await observe(sessionId, '#entry')
    expect(submit?.evidence).toMatchObject({ kind: 'submission', page: { element: { inputType: 'submit', formMethod: 'post' } } })
    expect(JSON.stringify(entry)).not.toContain('SYNTHETIC_VALUE_NOT_EVIDENCE')
    expect(before?.observation?.targetToken).toEqual(expect.any(String))
    expect(before?.evidence.page).not.toHaveProperty('targetToken')
    await submit?.release?.(); await entry?.release?.()
    await call(sessionId, 'browser_evaluate', { function: '() => { document.querySelector("#link").href="/business?changed=1"; }' }, true, serverId)
    const refused = await call(sessionId, 'browser_click', { target: '#link' }, false, serverId, { 'hbs.browser.actionObservation': before?.observation })
    expect(text(refused)).toContain('browser_action_target_changed')
    await before?.release?.()
    expect(listBrowserControlActivities().find(item => item.sessionId === sessionId)?.tabs[0].url).toBe(`${url}approval-evidence`)
    const refreshed = await observe(sessionId, '#link')
    await call(sessionId, 'browser_click', { target: '#link' }, true, serverId, { 'hbs.browser.actionObservation': refreshed?.observation })
    await refreshed?.release?.()
    expect(listBrowserControlActivities().find(item => item.sessionId === sessionId)?.tabs[0].url).toBe(`${url}business?changed=1`)
    await closeSessionMcpConnections(sessionId)

    const nodeSession = 'approval-node-identity'
    await call(nodeSession, 'browser_navigate', { url: `${url}approval-evidence` }, true, serverId)
    const beforeReplace = await observe(nodeSession, '#link')
    await call(nodeSession, 'browser_evaluate', { function: '() => { const node = document.querySelector("#link"); node.replaceWith(node.cloneNode(true)); }' }, true, serverId)
    const replacement = await observe(nodeSession, '#link')
    expect(replacement?.evidence).toEqual(beforeReplace?.evidence)
    expect(text(await call(nodeSession, 'browser_click', { target: '#link' }, false, serverId, { 'hbs.browser.actionObservation': beforeReplace?.observation }))).toContain('browser_action_target_changed')
    expect(listBrowserControlActivities().find(item => item.sessionId === nodeSession)?.tabs[0].url).toBe(`${url}approval-evidence`)
    await beforeReplace?.release?.(); await replacement?.release?.()

    const connectionId = listBrowserControlActivities().find(item => item.sessionId === nodeSession)!.connectionId!
    const release = (targetToken: string) => requestExistingMcpSessionExtension({ sessionId: nodeSession, serverId, connectionId, method: 'hbs/browser', params: { operation: 'releaseObservation', targetToken }, assertCurrent: () => {} })
    const stillPending = await observe(nodeSession, '#entry')
    for (let index = 0; index < 3; index++) {
      const abandoned = await observe(nodeSession, '#link')
      await abandoned?.release?.()
      expect(await release(abandoned!.observation!.targetToken!)).toMatchObject({ released: false })
      expect(text(await call(nodeSession, 'browser_click', { target: '#link' }, false, serverId, { 'hbs.browser.actionObservation': abandoned?.observation }))).toContain('browser_action_target_changed')
    }
    await call(nodeSession, 'browser_click', { target: '#entry' }, true, serverId, { 'hbs.browser.actionObservation': stillPending?.observation })
    expect(await release(stillPending!.observation!.targetToken!)).toMatchObject({ released: false })
    await stillPending?.release?.()
    const fresh = await observe(nodeSession, '#link')
    await call(nodeSession, 'browser_click', { target: '#link' }, true, serverId, { 'hbs.browser.actionObservation': fresh?.observation })
    await fresh?.release?.()
    expect(listBrowserControlActivities().find(item => item.sessionId === nodeSession)?.tabs[0].url).toBe(`${url}business`)
    await closeSessionMcpConnections(nodeSession)
  }, 90_000)

  it('captures trusted sign-in submissions privately, isolates private pages and guards synthetic private fill from model tools', async () => {
    await getHeadlessBrowserSetup(); const serverId = defaultHeadlessBrowserMcpServerId()!
    const submitSession = 'trusted-private-form'
    await call(submitSession, 'browser_navigate', { url: `${url}autofill` }, true, serverId)
    const pointsResult = await call(submitSession, 'browser_evaluate', { function: '() => [...document.querySelectorAll("input,button")].map(element => {const r=element.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})' }, true, serverId)
    const points = JSON.parse(text(pointsResult).split('### Result\n')[1].split('\n###')[0]) as { x: number; y: number }[]
    const submitAct = listBrowserControlActivities().find(row => row.sessionId === submitSession)!, submitTabId = submitAct.tabs[0].id
    const submitReq = (input: Record<string, unknown>) => requestExistingMcpSessionExtension({ sessionId: submitSession, serverId, connectionId: submitAct.connectionId!, method: 'hbs/browser', params: { ...input, tabId: submitTabId }, assertCurrent: () => {} }) as Promise<Record<string, unknown>>
    await submitReq({ operation: 'control', action: 'takeover' })
    const manual = async (input: Record<string, unknown>) => {
      const s = await submitReq({ operation: 'frame' }), p = (s.pages as { id: string; documentRevision: number }[]).find(item => item.id === submitTabId)!
      await submitReq({ operation: 'input', documentRevision: p.documentRevision, input })
    }
    await manual({ type: 'click', ...points[0] }); await manual({ type: 'text', text: 'TEST_HEADLESS_USER' })
    await manual({ type: 'click', ...points[1] }); await manual({ type: 'text', text: 'TEST_HEADLESS_SECRET' })
    await expect.poll(async () => (await submitReq({ operation: 'frame' })).pages).toEqual(expect.arrayContaining([expect.objectContaining({ id: submitTabId, privatePage: true })]))
    const blocked = await call(submitSession, 'browser_snapshot', {}, false, serverId)
    expect(text(blocked)).toContain('browser_private_login_waiting_user'); expect(JSON.stringify(blocked)).not.toContain('TEST_HEADLESS_SECRET')
    await manual({ type: 'key', key: 'Enter' })
    let captured: unknown
    await expect.poll(async () => { captured = (await submitReq({ operation: 'privateOffer' })).value; return Boolean(captured) }).toBe(true)
    expect(captured).toMatchObject({ kind: 'account', origin: new URL(url).origin, values: { username: 'TEST_HEADLESS_USER', password: 'TEST_HEADLESS_SECRET' } })
    expect((await submitReq({ operation: 'privateOffer' })).value).toBeUndefined()
    await manual({ type: 'navigate', url: `${url}business?password=URL_TEST_ONLY` })
    await expect(submitReq({ operation: 'finishPrivate' })).rejects.toThrow('页面仍有')
    await manual({ type: 'navigate', url: `${url}business` }); await submitReq({ operation: 'finishPrivate' }); await submitReq({ operation: 'control', action: 'resume' })
    const business = await call(submitSession, 'browser_snapshot', {}, true, serverId)
    expect(text(business)).toContain('Business page'); expect(JSON.stringify(business)).not.toContain('TEST_HEADLESS_SECRET'); expect(JSON.stringify(business)).not.toContain('URL_TEST_ONLY')
    await closeSessionMcpConnections(submitSession)

    const loginSession = 'private-login'
    const model = (name: string, args: Record<string, unknown> = {}, ok = true) => call(loginSession, name, args, ok, serverId)
    await model('browser_navigate', { url: `${url}autofill` })
    const loginAct = listBrowserControlActivities().find(row => row.sessionId === loginSession)!, sourceId = loginAct.tabs[0].id
    const loginReq = (tabId: string, input: Record<string, unknown>) => requestExistingMcpSessionExtension({ sessionId: loginSession, serverId, connectionId: loginAct.connectionId!, method: 'hbs/browser', params: { ...input, tabId }, assertCurrent: () => {} }) as Promise<Record<string, unknown>>
    const created = await loginReq(sourceId, { operation: 'createPrivateLogin' }), privateId = (created.value as { tabId: string }).tabId
    expect(privateId).not.toBe(sourceId); expect(created.pages).toEqual(expect.arrayContaining([expect.objectContaining({ id: privateId, privatePage: true })]))
    expect(text(await model('browser_tabs', { action: 'select', index: 1 }, false))).toContain('browser_private_login_waiting_user')
    const loginForms = (await loginReq(privateId, { operation: 'content', command: { action: 'forms' } })).value as { id: string; kind: string }[]
    await loginReq(privateId, { operation: 'content', command: { action: 'fill', kind: 'account', formId: loginForms.find(form => form.kind === 'account')!.id, values: { username: 'SYNTHETIC_USER', password: 'PRIVATE_TEST_ONLY' } } })
    expect(JSON.stringify(await model('browser_tabs', { action: 'list' }))).not.toContain('PRIVATE_TEST_ONLY')
    await loginReq(sourceId, { operation: 'control', action: 'resume' })
    await model('browser_tabs', { action: 'select', index: 0 })
    const ordinary = await model('browser_snapshot')
    expect(text(ordinary)).toContain('Source paragraph'); expect(JSON.stringify(ordinary)).not.toContain('PRIVATE_TEST_ONLY')
    const forbidden = await model('browser_run_code_unsafe', { code: 'async page => { const privatePage = page.context().pages()[1]; return await privatePage.locator("input[type=password]").inputValue(); }' }, false)
    expect(text(forbidden)).toContain('browser_private_login_waiting_user'); expect(JSON.stringify(forbidden)).not.toContain('PRIVATE_TEST_ONLY')
    expect(text(await model('browser_evaluate', { function: '() => document.body.innerText' }, false))).toContain('browser_private_login_waiting_user')
    await loginReq(privateId, { operation: 'control', action: 'takeover' })
    await loginReq(privateId, { operation: 'content', command: { action: 'submitLogin', formId: loginForms.find(form => form.kind === 'account')!.id, expectedOrigin: new URL(url).origin } })
    await expect.poll(async () => (await loginReq(privateId, { operation: 'content', command: { action: 'privacy' } })).value).toMatchObject({ populated: false })
    await loginReq(privateId, { operation: 'finishPrivate' }); await loginReq(privateId, { operation: 'control', action: 'resume' })
    await model('browser_tabs', { action: 'select', index: 1 })
    const afterLogin = await model('browser_snapshot'); expect(text(afterLogin)).toContain('Business page'); expect(JSON.stringify(afterLogin)).not.toContain('PRIVATE_TEST_ONLY')
    await closeSessionMcpConnections(loginSession)

    const userCall = (name: string, args: Record<string, unknown> = {}, expectedOk = true) => call('user-services', name, args, expectedOk, serverId)
    await userCall('browser_navigate', { url: `${url}autofill` })
    const userAct = listBrowserControlActivities().find(row => row.sessionId === 'user-services')!, userTabId = userAct.tabs[0].id
    const userReq = (params: Record<string, unknown>) => requestExistingMcpSessionExtension({ sessionId: 'user-services', serverId: userAct.serverId!, connectionId: userAct.connectionId!, method: 'hbs/browser', params: { ...params, tabId: userTabId }, assertCurrent: () => {} }) as Promise<Record<string, unknown>>
    const source = (await userReq({ operation: 'content', command: { action: 'text' } })).value as { version: string; paragraphs: { id: string; text: string }[] }
    await userReq({ operation: 'content', command: { action: 'apply', version: source.version, paragraphs: source.paragraphs.map(row => ({ id: row.id, source: row.text, text: `译：${row.text}` })) } })
    expect(text(await userCall('browser_snapshot'))).toContain('译：Source paragraph')
    await userReq({ operation: 'content', command: { action: 'restore' } })
    expect((await userReq({ operation: 'siteInfo' })).value).toMatchObject({ security: 'insecure' })
    const forms = (await userReq({ operation: 'content', command: { action: 'forms' } })).value as { id: string; kind: string }[]
    await userReq({ operation: 'control', action: 'takeover' })
    const filled = await userReq({ operation: 'content', command: { action: 'fill', kind: 'account', formId: forms.find(row => row.kind === 'account')!.id, values: { username: 'SYNTHETIC_USER', password: 'SYNTHETIC_PASSWORD' } } })
    expect(filled.value).toMatchObject({ filled: 2 })
    const blockedFill = await userCall('browser_snapshot', {}, false)
    expect(text(blockedFill)).toContain('browser_private_login_waiting_user'); expect(JSON.stringify(blockedFill)).not.toContain('SYNTHETIC_PASSWORD')
    await expect(userReq({ operation: 'finishPrivate' })).rejects.toThrow('页面仍有')
    const pages = filled.pages as { id: string; documentRevision: number }[]
    await userReq({ operation: 'input', documentRevision: pages.find(row => row.id === userTabId)!.documentRevision, input: { type: 'navigate', url } })
    await userReq({ operation: 'finishPrivate' }); await userReq({ operation: 'control', action: 'resume' })
    expect(text(await userCall('browser_snapshot'))).toContain('Ready')
    await closeSessionMcpConnections('user-services')
  }, 120_000)

  it('runs an ordinary Core conversation with every discovered default companion tool and returns after a real call', async () => {
    const setup = await getHeadlessBrowserSetup()
    expect(setup).toMatchObject({ configured: false, enabled: true })
    const serverId = defaultHeadlessBrowserMcpServerId()!
    const binding = resolveHostMcpServerAsset({ serverId, sessionId: 'default-companion', workspacePath: state.root })
    expect(binding.asset.args).toContain('--user-data-dir')
    const discovered = await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [binding.asset], sessionId: 'default-companion', workspacePath: state.root })
    expect(discovered.some(entry => entry.name === 'browser_navigate')).toBe(true)
    expect(discovered.every(entry => entry.mounted && entry.audit.executable), JSON.stringify(discovered.filter(entry => !entry.mounted).map(entry => entry.audit))).toBe(true)
    const snapshots = discovered.map(projectDiscoveredHbsMcpCapability).map(snapshotHbsMcpTool)
    expect(snapshots.some(entry => '$schema' in entry.registration.definition.inputSchema)).toBe(true)
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        requests.push(request)
        expect(request.tools).toHaveLength(discovered.length)
        if (requests.length === 1) {
          const tool = snapshots.find(entry => entry.executionCapability.name === 'browser_navigate')!.registration.definition
          yield { type: 'tool_call', call: { id: 'default-open', name: tool.name, arguments: { url }, argumentsJson: JSON.stringify({ url }) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(JSON.stringify(request.messages)).toContain('HBS browser integration')
          yield { type: 'text_delta', delta: 'Headless page opened and the conversation returned.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    const core = createHarnessCore({
      model,
      resolveTools: createHbsHarnessToolResolver({
        sessionId: 'default-companion', turnId: 'default-turn', registrations: snapshots.map(entry => entry.registration),
        executionPort: {
          execute: async request => {
            const selectedTool = snapshots.find(entry => entry.registration.capabilityId === request.capabilityId)!
            const result = await callManagedMcpTool(binding.asset, selectedTool.executionCapability.name, request.arguments, {
              workspacePath: state.root, hostAssetProvenance: createHostMcpAssetProvenance(binding), turnId: request.turnId, callId: request.callId,
              session: { sessionId: 'default-companion', identity: 'default-companion', isCurrent: () => revalidateHostMcpServerToolBinding(binding) },
            })
            expect(result.ok, JSON.stringify(result.errors)).toBe(true)
            return { status: 'completed', content: [{ type: 'text', text: text(result) }] }
          },
        },
      }),
    })
    const events = []
    for await (const event of core.runTurn({ sessionId: 'default-companion', turnId: 'default-turn', message: [{ type: 'text', text: 'Open the test page.' }] })) events.push(event)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(events)).toContain('Headless page opened and the conversation returned.')
    await closeSessionMcpConnections('default-companion')
  }, 60_000)

  it('uses an independently named package for real calls, isolated sessions and retained profiles', async () => {
    const saved = await saveHeadlessBrowserSetup({ enabled: true, settings: { schemaVersion: 1, browser: 'msedge', retainSession: true, executablePath: edge } })
    expect(saved).toMatchObject({ installed: true, enabled: true, engineVersion: '0.0.82' })
    const roots = { profileRoot: path.join(state.root, 'assets'), workspaceRoot: null }
    const inventory = scanFileAssets({ profileRoot: roots.profileRoot }, { scopes: ['profile'], kinds: ['mcp-server'] })
    const profile = { ...normalizeAgentProfiles(undefined)[0], mcpRefs: [{ kind: 'mcp-server' as const, id: HEADLESS_BROWSER_MCP_ID }] }
    const entries = projectRuntimeCapabilities(resolveAgentAssetAssembly(profile, { roots, ...inventory }))
    expect(entries.find(entry => entry.name === 'browser_navigate')).toMatchObject({ enabled: true, mounted: true, audit: { executable: true } })
    const alias = inventory.assets.find(entry => entry.asset.id === HEADLESS_BROWSER_MCP_ID)!.asset
    if (alias.kind !== 'mcp-server') throw new Error('Expected the retained MCP preset.')
    const canonical = (await getExtensionManager().listMcpAssets()).assets[0].asset
    const canonicalBinding = resolveHostMcpServerAsset({ serverId: canonical.id, sessionId: 'discovery', workspacePath: state.root })
    const countStarts = () => readFileSync(path.join(canonicalBinding.asset.env!.PLUGIN_DATA, 'process-starts.txt'), 'utf8').trim().split('\n').length
    for (const mountedAssets of [[alias, canonical], [canonical, alias]]) {
      invalidateMcpDiscoveryInspectionCache()
      const before = countStarts()
      const discovered = await discoverChatEnvironmentMcpCapabilities({ mountedAssets, sessionId: 'discovery', workspacePath: state.root })
      expect(discovered.some(entry => entry.name === 'browser_navigate')).toBe(true)
      expect(new Set(discovered.map(entry => entry.sourceRef.id))).toEqual(new Set([mountedAssets[0].id]))
      expect(countStarts() - before).toBe(1)
    }
    await call('browser-a', 'browser_navigate', { url })
    let snapshot = text(await call('browser-a', 'browser_snapshot'))
    const target = snapshot.match(/textbox "Name" \[ref=([^\]]+)\]/)?.[1]
    expect(target).toBeTruthy()
    await call('browser-a', 'browser_type', { target, text: 'retained session A' })
    snapshot = text(await call('browser-a', 'browser_snapshot'))
    await call('browser-a', 'browser_click', { target: snapshot.match(/button "Save" \[ref=([^\]]+)\]/)?.[1] })
    expect(text(await call('browser-a', 'browser_snapshot'))).toContain('Saved: retained session A')
    await call('browser-b', 'browser_navigate', { url })
    expect(text(await call('browser-b', 'browser_snapshot'))).not.toContain('retained session A')
    expect(text(await call('browser-a', 'browser_snapshot'))).toContain('retained session A')
    const screenshot = await call('browser-a', 'browser_take_screenshot')
    expect(screenshot.content?.some(value => (value as { type: string }).type === 'image')).toBe(true)
    const activity = listBrowserControlActivities().find((entry) => entry.sessionId === 'browser-a')!
    expect(activity.tabs.some((tab) => tab.url === url)).toBe(true)
    expect(activity.tabs.find(tab => tab.url === url)?.faviconUrl).toMatch(/^data:image\/png;base64,/)
    expect(activity.screenshotDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(activity.activity.status).toBe('completed')
    const named = text(await call('browser-a', 'browser_take_screenshot', { filename: 'named-headless.png', type: 'png' }))
    const savedPath = named.match(/\[Screenshot of viewport\]\(([^)]+)\)/)?.[1]
    expect(savedPath, named).toBeTruthy()
    expect(path.isAbsolute(savedPath!)).toBe(true)
    expect(existsSync(savedPath!)).toBe(true)
    expect(readFileSync(savedPath!).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    const artifactBinding = resolveHostMcpServerAsset({ serverId: HEADLESS_BROWSER_MCP_ID, sessionId: 'browser-a', workspacePath: state.root })
    const artifactRoot = artifactBinding.asset.args![artifactBinding.asset.args!.indexOf('--output-dir') + 1]!
    expect(savedPath).toBe(path.join(artifactRoot, 'named-headless.png'))
    expect(savedPath!.startsWith(artifactBinding.asset.cwd! + path.sep)).toBe(false)
    expect(text(await call('browser-a', 'browser_evaluate', { function: '() => { localStorage.setItem("hbs-probe", "kept"); return localStorage.getItem("hbs-probe"); }' }))).toContain('kept')
    await closeSessionMcpConnections('browser-a')
    const profileBinding = resolveHostMcpServerAsset({ serverId: HEADLESS_BROWSER_MCP_ID, sessionId: 'browser-a', workspacePath: state.root })
    const profilePath = profileBinding.asset.args![profileBinding.asset.args!.indexOf('--user-data-dir') + 1]
    expect(profilePath.startsWith(profileBinding.asset.env!.PLUGIN_DATA + path.sep)).toBe(true)
    expect(profileBinding.manifestPath).toMatch(/[/\\]mcp\.json$/u)
    expect(listBrowserControlActivities().find((entry) => entry.sessionId === 'browser-a')?.connected).toBe(false)
    await call('browser-a', 'browser_navigate', { url })
    expect(text(await call('browser-a', 'browser_evaluate', { function: '() => localStorage.getItem("hbs-probe")' }))).toContain('kept')
    expect((await getHeadlessBrowserSetup()).enabled).toBe(true)
    await saveHeadlessBrowserSetup({ enabled: false, settings: saved.settings })
    expect((await getHeadlessBrowserSetup()).enabled).toBe(false)
  }, 120_000)

  it('streams and edits the same headless page through an exact live connection, with handoff and fresh-observation recovery', async () => {
    await saveHeadlessBrowserSetup({ enabled: true, settings: { schemaVersion: 1, browser: 'msedge', retainSession: true, executablePath: edge } })
    await call('browser-handoff', 'browser_navigate', { url })
    const session = listBrowserControlActivities().find(entry => entry.sessionId === 'browser-handoff' && entry.connected)!
    expect(session.capabilities).toMatchObject({ live: true, input: true, handoff: true, stablePages: true })
    const tabId = session.tabs[0].id
    const request = async (params: Record<string, unknown>) => await requestExistingMcpSessionExtension({ sessionId: session.sessionId, serverId: session.serverId!, connectionId: session.connectionId!, method: 'hbs/browser', params: { tabId, ...params }, assertCurrent: () => {} }) as Record<string, unknown>
    const first = await request({ operation: 'frame' })
    const frame = first.frame as { dataUrl: string; width: number; height: number; documentRevision: number; pointer?: { x: number; y: number; documentRevision: number; action: string } }
    expect(frame.dataUrl).toMatch(/^data:image\/jpeg;base64,/)
    expect(frame.width).toBeGreaterThan(0)
    expect(frame.pointer).toMatchObject({ x: 24, y: 24, action: 'move', documentRevision: frame.documentRevision })
    await call('browser-handoff', 'browser_navigate', { url: `${url}next-document` })
    for (let index = 0; index < 4; index += 1) {
      await call('browser-handoff', 'browser_snapshot')
      const next = (await request({ operation: 'frame' })).frame as typeof frame
      expect(next.documentRevision).toBeGreaterThan(frame.documentRevision)
      expect(next.pointer).toMatchObject({ x: 24, y: 24, action: 'move', documentRevision: next.documentRevision })
    }
    const handoffFrame = (await request({ operation: 'frame' })).frame as typeof frame
    const handoffSnapshot = text(await call('browser-handoff', 'browser_snapshot'))
    const handoffSave = handoffSnapshot.match(/button "Save" \[ref=([^\]]+)\]/)?.[1]
    await request({ operation: 'control', action: 'takeover' })
    const queuedClick = call('browser-handoff', 'browser_click', { target: handoffSave }, false).then(text, String)
    expect((await request({ operation: 'frame' })).frame).not.toHaveProperty('pointer')
    expect((await request({ operation: 'state' })).control).toBe('human')
    await expect(request({ operation: 'input', documentRevision: frame.documentRevision, input: { type: 'text', text: 'stale input' } })).rejects.toThrow('browser_page_changed')
    await request({ operation: 'input', documentRevision: handoffFrame.documentRevision, input: { type: 'click', x: 120, y: 18 } })
    await request({ operation: 'input', documentRevision: handoffFrame.documentRevision, input: { type: 'text', text: '人工接管内容' } })
    await request({ operation: 'control', action: 'resume' })
    expect(await queuedClick).toContain('browser_observation_required')
    const resumed = text(await call('browser-handoff', 'browser_snapshot'))
    expect(resumed).toContain('人工接管内容')
    expect(resumed).not.toContain('Saved:')
    await call('browser-handoff', 'browser_click', { target: resumed.match(/button "Save" \[ref=([^\]]+)\]/)?.[1] })
    expect(text(await call('browser-handoff', 'browser_snapshot'))).toContain('Saved: 人工接管内容')
    expect(listBrowserControlActivities().find(entry => entry.sessionId === session.sessionId && entry.connected)?.connectionId).toBe(session.connectionId)
    await request({ operation: 'close' })
    await expect(request({ operation: 'frame' })).rejects.toThrow('browser_original_page_closed')
  }, 120_000)
})
