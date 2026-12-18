// SPDX-License-Identifier: MPL-2.0
import { marketplaceModeration } from '../extensions/marketplace-moderation'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { McpServerInspectionResult } from '@shared/extensions/mcp'

const host = vi.hoisted(() => ({
  root: '',
  metadata: { future: 'keep' } as Record<string, unknown>,
  mockSessionDb: true,
  plugin: undefined as { asset: McpServerAsset; scope: 'profile'; manifestPath: string; contentHash: string } | undefined,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: {
    isPackaged: false,
    getPath: () => path.join(host.root, 'user-data'),
    getAppPath: () => path.join(host.root, 'app'),
  },
  dialog: {
    showMessageBox: vi.fn(() => { throw new Error('MCP tests must not show a process-launch dialog') }),
  },
}).electronMock)
vi.mock('../extensions/extension-manager-instance', () => ({
  getExtensionManager: () => ({
    resolveMcpAsset: (id: string) => host.plugin?.asset.id === id ? host.plugin : undefined,
    listMcpAssets: async () => ({ assets: [], errors: [] }),
  }),
}))
vi.mock('../persistence/database/app-database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence/database/app-database')>()
  return {
    ...actual,
    getSessionById: (id: string) => (host.mockSessionDb ? { id } as ReturnType<typeof actual.getSessionById> : actual.getSessionById(id)),
    getSessionMetadata: (id: string) => (host.mockSessionDb ? host.metadata : actual.getSessionMetadata(id)),
    updateSessionMeta: (id: string, value: { metadata?: Record<string, unknown> }) => {
      if (host.mockSessionDb) {
        if (value.metadata) host.metadata = value.metadata
        return
      }
      return actual.updateSessionMeta(id, value)
    },
  }
})
vi.mock('../persistence/session-runtime-authority-lifecycle', async (importOriginal) => ({
  ...await importOriginal<typeof import('../persistence/session-runtime-authority-lifecycle')>(),
  getMainSessionRuntimeAuthorityGeneration: () => 0,
}))
vi.mock('../tools/permissions/session-security-instance', async () => (
  (await import('../tools/permissions/test-support/session-security-instance-stub')).sessionSecurityInstanceModuleStub
))
vi.mock('../tools/runtime-command/runtime-command-broker-client', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../tools/runtime-command/runtime-command-broker-client')>()
  return {
    ...mod,
    createRuntimeCommandBrokerClient: () => mod.createRuntimeCommandBrokerClient({
      paths: mod.createProductionRuntimeCommandBrokerPathResolver({
        isPackaged: false,
        moduleDir: path.join(process.env.HBS_NATIVE_TEST_ROOT ?? process.cwd(), 'electron/services'),
        localAppData: host.root,
      }),
    }),
  }
})

import { loadConfig, loadWebSearchSettings, readWebSearchApiKey, saveWebSearchSettings } from './config-store'
import { projectMcpConnectionAvailability } from './mcp-connection-status'
import { cleanupRemovedMcpServerReferences } from './mcp-reference-cleanup'
import {
  installServiceConfigurationService,
  ServiceConfigurationService,
  type ServiceConfigurationContext,
} from './service-configuration'
import { SettingsApprovalHost } from './settings-approval-host'
import { deleteHostAssetManifest, readHostAssetInventory, writeHostAssetManifest } from '../assets/host-asset-inventory'
import { discoverChatEnvironmentMcpCapabilities } from '../chat/context/chat-environment-capability-projection'
import { describeAdmittedHbsMcpTool, projectDiscoveredHbsMcpCapability } from '../harness/chat/hbs-harness-mcp-tools'
import { createHbsHarnessSettingsToolResolver } from '../harness/chat/hbs-harness-settings-tools'
import {
  createHostMcpAssetProvenance,
  hostMcpToolBindingIdentity,
  resolveHostMcpServerConfiguration,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
} from '../harness/mcp/mcp-host-asset-registry'
import { installRuntimeLocaleGuardHostPorts } from '../harness/runtime-control/runtime-locale-guard'
import { closeDatabase, getDb, getSessionMetadata } from '../persistence/database/app-database'
import { readMcpCredentialValue } from '../persistence/mcp-credential-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { providerAuthStoreTestHooks } from '../providers/auth/provider-auth-store'
import { mcpDiscoveryInspectionCache } from '../tools/mcp/mcp-discovery-inspection-cache'
import { callManagedMcpTool, getMcpServerRuntime, startMcpServer, stopMcpServer } from '../tools/mcp/mcp-server-lifecycle'
import { closeAllSessionMcpConnections } from '../tools/mcp/mcp-session-connections'
import { resolveHostMcpToolTimeoutMs } from '../tools/mcp/mcp-tool-timeout-preferences'
import { configureDefaultHostMcpTrustedRuntimeAuthority, HOST_MCP_NODE_RUNTIME_ID } from '../tools/mcp/mcp-trusted-runtime-authority'
import { resolveMainHbsWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState, resetTestHbsSessionSecurityInstances } from '../tools/permissions/test-support/create-turn-permission-state'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import { scanFileAssets } from '../workspace/assets/asset-scanner'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../workspace/local-space/local-space'

describe('service configuration via existing settings, asset and credential owners', () => {
  const parent = path.resolve('.tmp/test-artifacts/service-configuration')
  let root: string
  let service: ServiceConfigurationService
  const approve = vi.fn()
  const credential = vi.fn()
  const changed = vi.fn()
  const openAuthorization = vi.fn()
  const writeAsset = vi.fn<ConstructorParameters<typeof ServiceConfigurationService>[0]['writeAsset']>()
  const context = (): ServiceConfigurationContext => ({ sessionId: 'session', invocationId: 'configure', assertCurrent: () => {}, approve })

  beforeEach(() => {
    host.mockSessionDb = true
    mkdirSync(parent, { recursive: true })
    root = mkdtempSync(path.join(parent, 'run-'))
    host.root = root
    host.metadata = { future: 'keep' }
    host.plugin = undefined
    mkdirSync(path.join(root, 'app'))
    mkdirSync(path.join(root, 'user-data'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    approve.mockReset().mockResolvedValue({ approved: true })
    credential.mockReset().mockResolvedValue('private-service-key')
    changed.mockReset()
    openAuthorization.mockReset()
    writeAsset.mockReset().mockImplementation((input, guard) => writeHostAssetManifest(input, () => null, guard))
    service = new ServiceConfigurationService({
      inventory: async () => {
        const profileRoot = resolveProfileAssetRoot({ config: loadConfig().localSpace, legacyBaseDir: resolveLegacyAppBaseDir() })
        return { roots: { profileRoot, workspaceRoot: null }, ...scanFileAssets({ profileRoot }, { scopes: ['profile'], kinds: ['mcp-server'], canonicalReadRoot: profileRoot }) }
      },
      writeAsset,
      deleteAsset: async (input, guard) => deleteHostAssetManifest(input, guard),
      credential,
      changed,
      openAuthorization,
    })
  })

  afterEach(async () => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (path.dirname(root) !== parent) throw new Error('Unexpected test artifact directory')
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('stores an execution timeout for a read-only plugin without rewriting its manifest or authority', async () => {
    const serverId = 'plugin:fixture:remote'
    const manifestPath = path.join(root, 'mcp.json')
    const raw = '{"plugin-source":"preserve"}'
    writeFileSync(manifestPath, raw)
    const asset: McpServerAsset = {
      kind: 'mcp-server', schemaVersion: 1, id: serverId, name: 'Plugin MCP', version: '1.0.0', source: 'local', scope: 'global',
      transport: 'http', enabled: true, url: 'https://example.com/mcp', metadata: { extensionId: 'fixture', readonly: true },
    }
    host.plugin = { asset, scope: 'profile', manifestPath, contentHash: 'fixture-manifest' }
    const manager = new ServiceConfigurationService({
      inventory: async () => ({ roots: { profileRoot: root, workspaceRoot: null }, assets: [{ asset, kind: 'mcp-server', manifestPath, scope: 'profile' }], errors: [] }),
      writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
    })
    const binding = resolveHostMcpServerToolBinding({ serverId })
    expect(await manager.execute({ action: 'tool_timeout', serverId, toolTimeoutMs: 180_000 }, context())).toMatchObject({
      status: 'completed', connections: [{ serverId, editable: false, toolTimeoutMs: 180_000, toolTimeoutOverrideMs: 180_000 }],
    })
    expect(resolveHostMcpToolTimeoutMs(binding.asset, undefined, binding.manifestPath)).toBe(180_000)
    expect(resolveHostMcpToolTimeoutMs(binding.asset, 500, binding.manifestPath)).toBe(500)
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(true)
    expect(readFileSync(manifestPath, 'utf8')).toBe(raw)
    expect(writeAsset).not.toHaveBeenCalled()
    expect(await manager.execute({ action: 'tool_timeout', serverId, toolTimeoutMs: null }, context())).toMatchObject({
      status: 'completed', connections: [{ serverId, toolTimeoutMs: 60_000 }],
    })
  })

  it('withdraws only a revoked HTTP endpoint, preserving the saved connection and unrelated services', async () => {
    const url = 'https://example.org/mcp'
    const added = await service.execute({ action: 'mcp', name: 'Test endpoint', url }, context())
    await service.execute({ action: 'mcp', name: 'Other', url: url + '-other' }, context())
    const hasRevoked = vi.spyOn(marketplaceModeration, 'hasRevokedHttp', 'get').mockReturnValue(true)
    const denied = vi.spyOn(marketplaceModeration, 'http').mockImplementation(value => value === url)
    try {
      expect(await service.disableRevokedMarketConnections()).toEqual(['Test endpoint'])
      const after = await service.connections(context())
      expect(after.find(item => item.serverId === added.configuredMcpServerId)?.enabled).toBe(false)
      expect(after.find(item => item.name === 'Other')?.enabled).toBe(true)
      const retry = await service.execute({ action: 'mcp', serverId: added.configuredMcpServerId, enabled: true }, context())
      expect(retry.status).not.toBe('completed')
    } finally {
      hasRevoked.mockRestore()
      denied.mockRestore()
    }
  })

  it('saves localhost HTTP connections, rechecks marketplace targets, and reports partial post-commit list failures', async () => {
    const result = await service.execute({ action: 'mcp', name: 'Local HTTP', url: 'http://127.0.0.1:3210/mcp' }, context())
    expect(result.status).toBe('completed')
    expect(writeAsset).toHaveBeenCalledOnce()
    const listed = await service.execute({ action: 'list' }, context())
    expect(listed.connections).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Local HTTP', url: 'http://127.0.0.1:3210/mcp', enabled: true })]))
    expect(result.configuredMcpServerId).toBe(listed.connections!.find(connection => connection.name === 'Local HTTP')!.serverId)
    expect(host.metadata.serviceMcpServerIds).toContain(result.configuredMcpServerId)

    const target = listed.connections!.find(c => c.name === 'Local HTTP')!
    const request = { action: 'mcp', serverId: target.serverId, enabled: false }
    expect((await service.execute(request, { ...context(), catalogHttpTarget: { ...target, name: 'Stale' } })).status).toBe('failed')
    expect((await service.execute(request, { ...context(), catalogHttpTarget: target })).connections).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Local HTTP', enabled: false })]),
    )

    const failing = new ServiceConfigurationService({
      inventory: async () => { throw new Error('inventory unavailable') },
      writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
    })
    const saved = await failing.execute({ action: 'mcp', name: 'Saved', url: 'https://example.com/mcp' }, context())
    expect(saved).toMatchObject({ status: 'partial', configurationSaved: true, configuredMcpServerId: expect.any(String) })
    expect((await service.connections(context())).map(item => item.serverId)).toContain(saved.configuredMcpServerId)
  })

  it('reports incomplete connection inventories without leaking raw paths and delivers facts through Core', async () => {
    for (const { scope, message } of [
      { scope: 'profile' as const, message: 'asset_scan_time_budget_exceeded' },
      { scope: 'system' as const, message: 'asset_scan_time_budget_exceeded' },
      { scope: 'profile' as const, message: 'Cannot read C:\\private\\sk-fixture-secret.json' },
    ]) {
      const partial = new ServiceConfigurationService({
        inventory: vi.fn().mockResolvedValue({
          roots: { profileRoot: root, workspaceRoot: null }, assets: [],
          errors: [{ scope, kind: 'mcp-server', manifestPath: 'C:\\private\\sk-fixture-secret.json', message }],
        }),
        writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
      })
      const result = await partial.execute({ action: 'list' }, context())
      expect(result).toMatchObject({
        status: 'partial', connections: [],
        connectionInventory: { complete: false, errors: [{ scope, reasonCode: message === 'asset_scan_time_budget_exceeded' ? message : 'asset_inventory_read_failed' }] },
      })
      expect(result.message).toContain('Do not treat an absent entry as proof that it was deleted.')
      expect(JSON.stringify(result)).not.toContain('sk-fixture-secret')
      expect(JSON.stringify(result)).not.toContain('C:\\\\private')
    }
    expect(approve).not.toHaveBeenCalled()
    expect(writeAsset).not.toHaveBeenCalled()

    // Retains readable connections alongside scan failure; ignores presentation-only errors.
    const saved = await service.execute({ action: 'mcp', name: 'Readable', url: 'https://example.com/mcp' }, context())
    const serverId = saved.connections![0].serverId
    const profileRoot = resolveProfileAssetRoot({ config: loadConfig().localSpace, legacyBaseDir: resolveLegacyAppBaseDir() })
    const scanned = scanFileAssets({ profileRoot }, { scopes: ['profile'], kinds: ['mcp-server'], canonicalReadRoot: profileRoot })
    const partialReadable = new ServiceConfigurationService({
      inventory: vi.fn().mockResolvedValue({
        roots: { profileRoot, workspaceRoot: null }, ...scanned,
        errors: [{ scope: 'profile', kind: 'mcp-server', manifestPath: 'private', message: 'asset_scan_file_bytes_exceeded' }],
      }),
      writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
    })
    expect(await partialReadable.execute({ action: 'list' }, context())).toMatchObject({
      status: 'partial', connections: [{ serverId, name: 'Readable' }],
      connectionInventory: { complete: false, errors: [{ scope: 'profile', reasonCode: 'asset_scan_file_bytes_exceeded' }] },
    })

    const presentation = new ServiceConfigurationService({
      inventory: vi.fn().mockResolvedValue({
        roots: { profileRoot: root, workspaceRoot: null }, assets: [],
        errors: [{ scope: 'profile', kind: 'mcp-server', manifestPath: 'private', message: 'presentation unavailable', affectsResolution: false }],
      }),
      writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
    })
    expect(await presentation.execute({ action: 'list' }, context())).toMatchObject({ status: 'completed', connections: [], connectionInventory: { complete: true, errors: [] } })

    // Core turn receives partial inventory facts cleanly.
    const corePartial = new ServiceConfigurationService({
      inventory: vi.fn().mockResolvedValue({
        roots: { profileRoot: root, workspaceRoot: null }, assets: [],
        errors: [{ scope: 'profile', kind: 'mcp-server', manifestPath: 'private-secret', message: 'asset_scan_file_count_budget_exceeded' }],
      }),
      writeAsset, deleteAsset: vi.fn(), credential, changed, openAuthorization,
    })
    const release = installServiceConfigurationService(corePartial)
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 'session', turnId: 'inventory-turn',
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration('session'),
        permissionState: () => undefined, settingsEnabled: false, servicesEnabled: true,
      }),
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) yield { type: 'tool_call', call: { id: 'list-incomplete', name: 'configure_service', arguments: { action: 'list' }, argumentsJson: '{"action":"list"}' } }
          else {
            const result = request.messages.find(message => message.toolResult?.callId === 'list-incomplete')!
            const text = result.content.filter(part => part.type === 'text').map(part => part.text).join('')
            expect(JSON.parse(text)).toMatchObject({ status: 'partial', connections: [], connectionInventory: { complete: false, errors: [{ reasonCode: 'asset_scan_file_count_budget_exceeded' }] } })
            expect(text).not.toContain('private-secret')
            yield { type: 'text_delta', delta: 'The listing is incomplete; an absent connection is not proven deleted.' }
          }
          yield { type: 'done' }
        },
      },
    })
    try {
      let terminal = ''
      for await (const event of core.runTurn({ sessionId: 'session', turnId: 'inventory-turn', message: [{ type: 'text', text: 'List the saved connections.' }] })) terminal = event.type
      expect(terminal).toBe('turn_completed')
      expect(requests).toHaveLength(2)
    } finally { release() }
  })

  it('rejects unsupported or arbitrary fields without echoing argument values before approval or mutation', async () => {
    for (const { action, input, field, allowed } of [
      { action: 'stdio', input: { authentication: { type: 'header', credentialId: 'private-argument-value' } }, field: 'authentication', allowed: 'runtimeId' },
      { action: 'stdio', input: { command: 'private-argument-value' }, field: 'command', allowed: 'runtimeId' },
      { action: 'mcp', input: { runtimeId: 'private-argument-value' }, field: 'runtimeId', allowed: 'authentication' },
    ]) {
      const result = await service.execute({ action, ...input }, context())
      expect(result).toMatchObject({
        status: 'failed', configurationSaved: false,
        parameterError: { code: 'service_configuration_field_invalid', action, field, allowedFields: expect.arrayContaining([allowed]) },
      })
      expect(result.message).toContain(`Field "${field}" is not allowed for action "${action}". Remove it.`)
      expect(JSON.stringify(result)).not.toContain('private-argument-value')
    }
    for (const field of ['prefix', 'action']) {
      const result = await service.execute({ action: 'mcp', name: 'Remote', url: 'https://example.com/mcp', authentication: { type: 'none', [field]: 'private-argument-value' } }, context())
      expect(result).toMatchObject({ status: 'failed', configurationSaved: false, parameterError: { field: `authentication.${field}`, allowedFields: ['type'] } })
      expect(JSON.stringify(result)).not.toContain('private-argument-value')
    }
    for (const field of ['C:\\private\\key.txt', 'sk-private-fixture-secret']) {
      const result = await service.execute({ action: 'stdio', [field]: 'private-argument-value' }, context())
      expect(result).toMatchObject({ status: 'failed', configurationSaved: false, parameterError: { action: 'stdio', field: '[unrecognized]', allowedFields: expect.arrayContaining(['runtimeId']) } })
      expect(JSON.stringify(result)).not.toContain(JSON.stringify(field).slice(1, -1))
      expect(JSON.stringify(result)).not.toContain('private-argument-value')
    }
    expect(approve).not.toHaveBeenCalled()
    expect(writeAsset).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('manages stdio lifecycle: uncertain writes, stale code guard, missing entries, credentials, and broken runtimes', async () => {
    expect(await service.execute({ action: 'runtimes' }, context())).toMatchObject({ runtimes: [expect.objectContaining({ runtimeId: HOST_MCP_NODE_RUNTIME_ID })] })

    // Missing entry -> diagnose -> repair -> plainEnv update without dialog.
    const createdMissing = await service.execute({ action: 'stdio', name: 'Local', runtimeId: HOST_MCP_NODE_RUNTIME_ID, cwd: root, args: ['missing.cjs'] }, context())
    expect(createdMissing.status, createdMissing.message).toBe('completed')
    const missingId = createdMissing.connections![0].serverId
    expect(createdMissing.connections![0].availability).toMatchObject({ state: 'missing_dependency', dependencies: 'missing', selection: 'selected' })
    writeFileSync(path.join(root, 'missing.cjs'), 'console.log("entry prepared")')
    expect((await service.execute({ action: 'list' }, { ...context(), admittedMcpTools: [] })).connections![0].availability).toMatchObject({ state: 'not_mounted', dependencies: 'unknown', admission: 'not_admitted' })
    expect(await service.execute({ action: 'stdio', serverId: missingId, plainEnv: [{ key: 'PUBLIC_MODE', value: 'fixture' }] }, context())).toMatchObject({ status: 'completed' })
    expect(resolveHostMcpServerToolBinding({ serverId: missingId }).asset.plainEnv).toEqual({ PUBLIC_MODE: 'fixture' })
    expect(approve.mock.calls.every(call => call[1] === false)).toBe(true)

    // Detect code changed during approval wait.
    approve.mockImplementationOnce(async () => { writeFileSync(path.join(root, 'missing.cjs'), 'console.log("after")'); return { approved: true } })
    expect(await service.execute({ action: 'inspect', serverId: missingId }, context())).toMatchObject({ status: 'failed', message: 'mcp_asset_authority_changed' })
    expect(approve.mock.calls.at(-1)![0][0].before).toMatchObject({ args: ['missing.cjs'], cwd: root, execution: 'unsandboxed-local-process' })

    // Uncertain credential write does not replay and preserves committed secret.
    writeAsset.mockImplementationOnce(async (input, guard) => {
      await writeHostAssetManifest(input, () => null, { assertCurrent: guard!.assertCurrent })
      throw new Error('receipt_lost')
    })
    const count = writeAsset.mock.calls.length
    const uncertain = await service.execute({ action: 'credential', target: { kind: 'mcp-env', serverId: missingId, name: 'ACCESS_TOKEN' } }, context())
    expect(uncertain).toMatchObject({ status: 'completion_unknown' })
    expect(uncertain.configurationSaved).toBeUndefined()
    expect(writeAsset).toHaveBeenCalledTimes(count + 1)
    const ref = resolveHostMcpServerToolBinding({ serverId: missingId }).asset.envCredentialRefs!.ACCESS_TOKEN
    expect(readMcpCredentialValue(ref)).toBe('private-service-key')
    expect(readFileSync(resolveHostMcpServerToolBinding({ serverId: missingId }).manifestPath, 'utf8')).not.toContain('private-service-key')

    // Disable & delete preserves shared secret and unrelated session metadata.
    const binding = resolveHostMcpServerToolBinding({ serverId: missingId })
    await service.execute({ action: 'stdio', serverId: missingId, enabled: false }, context())
    expect(await service.execute({ action: 'delete', serverId: missingId }, context())).toMatchObject({ status: 'completed', connections: [] })
    expect(existsSync(binding.manifestPath)).toBe(false)
    expect(readMcpCredentialValue(ref)).toBe('private-service-key')
    expect(revalidateHostMcpServerToolBinding(binding)).toBe(false)
    expect(host.metadata.future).toBe('keep')

    // Broken stdio entry can be renamed/disabled after runtime disappears and deleted cleanly.
    const broken = await service.execute({ action: 'stdio', name: 'Broken', runtimeId: HOST_MCP_NODE_RUNTIME_ID, cwd: root, args: ['absent.cjs'] }, context())
    const brokenId = broken.connections![0].serverId
    const source = resolveHostMcpServerConfiguration({ serverId: brokenId })
    writeFileSync(source.manifestPath, JSON.stringify({ ...source.asset, launch: { kind: 'node-script', runtimeId: 'removed-runtime', scriptArgIndex: 0 } }))
    expect(await service.execute({ action: 'stdio', serverId: brokenId, name: 'Retained', enabled: false }, context())).toMatchObject({ status: 'completed' })
    expect(resolveHostMcpServerConfiguration({ serverId: brokenId }).asset).toMatchObject({ enabled: false, name: 'Retained', launch: { runtimeId: 'removed-runtime' } })
    approve.mockResolvedValueOnce({ approved: false, status: 'denied' })
    expect(await service.execute({ action: 'delete', serverId: brokenId }, context())).toMatchObject({ status: 'blocked' })
    expect(await service.execute({ action: 'delete', serverId: brokenId }, context())).toMatchObject({ status: 'completed', connections: [] })
  })

  it('manages remote MCP admission, header secrets, endpoint changes, logout, credential hijacking prevention, and serverInfo', async () => {
    // Admission vs profile selection + session exclusion + stale delete guard.
    const created = await service.execute({ action: 'mcp', name: 'Remote', url: 'https://example.com/mcp', mount: false }, context())
    const serverId = created.connections![0].serverId
    const binding = resolveHostMcpServerToolBinding({ serverId })
    const turn = { ...context(), selectedMcpServerIds: [serverId], admittedMcpTools: [{ serverId, name: 'mcp_fixture', bindingDigest: hostMcpToolBindingIdentity(binding) }] }
    expect((await service.execute({ action: 'list' }, turn)).connections![0].availability).toMatchObject({ state: 'executable', selection: 'not_selected', admission: 'admitted' })
    await service.execute({ action: 'mount', serverId, mount: true }, turn)
    expect(host.metadata.serviceMcpExcludedServerIds).toEqual([])
    await service.execute({ action: 'mount', serverId, mount: false }, turn)
    expect(host.metadata.serviceMcpExcludedServerIds).toEqual([serverId])
    expect((await service.execute({ action: 'list' }, turn)).connections![0].availability?.admission).toBe('admitted')
    await service.execute({ action: 'mcp', serverId, name: 'Renamed elsewhere' }, context())
    expect((await service.execute({ action: 'list' }, turn)).connections![0].availability?.admission).toBe('not_admitted')

    // Observed serverInfo is projected onto summary and cleared when server config changes.
    await mcpDiscoveryInspectionCache.getOrLoad({
      key: `obs:${serverId}`, serverId,
      load: async () => ({ serverId, ok: true, status: 'ok', startedAt: '2026-12-03T00:00:00.000Z', durationMs: 12, serverInfo: { name: 'codegraph', version: '1.6.7' }, tools: [], resources: [], prompts: [], errors: [] }),
    })
    expect((await service.execute({ action: 'list' }, context())).connections?.find(conn => conn.serverId === serverId)?.serverInfo).toEqual({ name: 'codegraph', version: '1.6.7' })
    await service.execute({ action: 'mcp', serverId, url: 'https://codegraph-v2.example.com/mcp' }, context())
    expect((await service.execute({ action: 'list' }, context())).connections?.find(conn => conn.serverId === serverId)?.serverInfo).toBeUndefined()

    approve.mockImplementationOnce(async () => {
      const current = resolveHostMcpServerToolBinding({ serverId })
      await writeHostAssetManifest({ scope: 'profile', asset: { ...current.asset, name: 'Changed elsewhere' } }, () => null)
      return { approved: true }
    })
    expect(await service.execute({ action: 'delete', serverId }, context())).toMatchObject({ status: 'failed', message: 'mcp_asset_authority_changed' })
    await service.execute({ action: 'delete', serverId }, context())

    // Header secret binding, logout while disabled, endpoint change isolation, and foreign manifest hijack prevention.
    const hdr = await service.execute({ action: 'mcp', name: 'Example MCP', url: 'https://mcp.example.com/mcp', authentication: { type: 'header', headerName: 'x-api-key' } }, context())
    const hdrId = hdr.connections![0].serverId
    await service.execute({ action: 'credential', target: { kind: 'mcp-header', serverId: hdrId } }, context())
    const hdrBinding = resolveHostMcpServerToolBinding({ serverId: hdrId })
    const auth = hdrBinding.asset.authentication!
    expect(auth.type === 'header' && readMcpCredentialValue(auth.credentialId!)).toBe('private-service-key')
    expect(readFileSync(hdrBinding.manifestPath, 'utf8')).not.toContain('private-service-key')

    await writeHostAssetManifest({ scope: 'profile', asset: { ...hdrBinding.asset, id: 'imported-service', source: 'community', name: 'Imported', url: 'https://other.example.com/mcp' } }, () => null)
    expect(() => resolveHostMcpServerToolBinding({ serverId: 'imported-service' })).toThrow('mcp_credential_binding_requires_host_configuration')
    const listedWithHijack = await service.execute({ action: 'list' }, context())
    expect(listedWithHijack.connections?.find(c => c.serverId === 'imported-service')?.authentication.state).toBe('failed')
    expect(listedWithHijack.connections?.find(c => c.serverId === hdrId)?.authentication.state).toBe('configured')

    await service.execute({ action: 'mcp', serverId: hdrId, enabled: false }, context())
    expect(await service.execute({ action: 'logout', serverId: hdrId }, context())).toMatchObject({ status: 'completed', authentication: { state: 'needs_auth' } })
    expect(resolveHostMcpServerToolBinding({ serverId: hdrId }).asset).toMatchObject({ enabled: false, authentication: { type: 'header', headerName: 'x-api-key' } })
    expect(auth.type === 'header' && readMcpCredentialValue(auth.credentialId!)).toBe('private-service-key')

    await service.execute({ action: 'mcp', serverId: hdrId, enabled: true, url: 'https://other-endpoint.example.com/mcp' }, context())
    expect(resolveHostMcpServerToolBinding({ serverId: hdrId }).asset.authentication).toBeUndefined()
    expect(auth.type === 'header' && readMcpCredentialValue(auth.credentialId!)).toBe('private-service-key')
  })

  it('tests named and active search providers, handles cancellation/errors, and imports search credentials securely', async () => {
    saveWebSearchSettings({
      activeProviderId: 'bing',
      providers: [
        { providerId: 'bing', status: 'enabled', apiKey: 'bing-retained-key', endpoint: 'https://retained.example.com', region: 'retained' },
        { providerId: 'mock', status: 'disabled', maxResults: 7 },
        { providerId: 'serper', status: 'enabled', apiKey: 'serper-key', endpoint: 'https://unused.example.com' },
        { providerId: 'tavily', status: 'enabled', apiKey: 'tavily-key' },
      ],
    })
    const file = path.join(root, 'user-data/.config/settings.json')
    const saved = readFileSync(file, 'utf8')
    const settings = loadWebSearchSettings()
    expect(settings.providers.find(item => item.providerId === 'serper')).toMatchObject({ runtimeAvailable: true, endpoint: 'https://google.serper.dev/search', endpointHost: 'google.serper.dev' })
    expect(settings.providers.find(item => item.providerId === 'tavily')).toMatchObject({ runtimeAvailable: true, endpoint: 'https://api.tavily.com/search' })
    expect(settings.providers.find(item => item.providerId === 'bing')).toMatchObject({ runtimeAvailable: false, hasApiKey: true, region: 'retained' })
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => new Response(JSON.stringify(
      String(url).includes('serper')
        ? { organic: [{ title: 'Serper', link: 'https://example.com', snippet: 'Result' }] }
        : { results: [{ title: 'Tavily', url: 'https://example.com', content: 'Result' }] },
    ))))
    for (const providerId of ['serper', 'tavily']) {
      expect(await service.execute({ action: 'test_search', providerId }, context())).toMatchObject({ verification: { category: 'ok', resultCount: 1, providerId } })
    }
    expect(readFileSync(file, 'utf8')).toBe(saved)
    expect(readWebSearchApiKey('bing')).toBe('bing-retained-key')

    // Named provider tests do not switch active service on success, HTTP 401/503, disabled/invalid, or cancellation.
    saveWebSearchSettings({
      activeProviderId: 'brave',
      providers: [
        { providerId: 'brave', status: 'enabled', apiKey: 'brave-fixture-key' },
        { providerId: 'exa', status: 'enabled', apiKey: 'exa-fixture-key' },
      ],
    })
    const persisted = readFileSync(file, 'utf8')
    const multiFetch = vi.fn(async (url: string | URL) => new Response(JSON.stringify(
      String(url).includes('api.exa.ai')
        ? { results: [{ title: 'Exa fixture', url: 'https://example.com', highlights: ['Fixture result'] }] }
        : { web: { results: [{ title: 'Brave fixture', url: 'https://example.com', description: 'Fixture result' }] } },
    )))
    vi.stubGlobal('fetch', multiFetch)
    const selected = await service.execute({ action: 'test_search', providerId: 'exa' }, context())
    expect(selected).toMatchObject({ status: 'completed', verification: { providerId: 'exa', category: 'ok', resultCount: 1 } })
    expect(multiFetch).toHaveBeenCalledExactlyOnceWith('https://api.exa.ai/search', expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'exa-fixture-key' }) }))
    expect(await service.execute({ action: 'test_search' }, context())).toMatchObject({ status: 'completed', verification: { providerId: 'brave', category: 'ok' } })
    expect(readFileSync(file, 'utf8')).toBe(persisted)
    expect(JSON.stringify([selected, approve.mock.calls])).not.toContain('fixture-key')

    for (const status of [401, 503]) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })))
      expect(await service.execute({ action: 'test_search', providerId: 'exa' }, context())).toMatchObject({
        status: 'completed', verification: { providerId: 'exa', status: 'failed', category: status === 401 ? 'auth' : 'unavailable' },
      })
      expect(readFileSync(file, 'utf8')).toBe(persisted)
    }

    const controller = new AbortController()
    const abortFetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    }))
    vi.stubGlobal('fetch', abortFetch)
    const cancelled = service.execute({ action: 'test_search', providerId: 'exa' }, { ...context(), signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() })
    await vi.waitFor(() => expect(abortFetch).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(await cancelled).toMatchObject({ status: 'cancelled', configurationSaved: false })
    expect(readFileSync(file, 'utf8')).toBe(persisted)

    saveWebSearchSettings({ activeProviderId: 'brave', providers: [{ providerId: 'exa', status: 'disabled' }] })
    const noCall = vi.fn()
    vi.stubGlobal('fetch', noCall)
    expect(await service.execute({ action: 'test_search', providerId: 'exa' }, context())).toMatchObject({ status: 'completed', verification: { providerId: 'exa', category: 'disabled' } })
    expect(await service.execute({ action: 'test_search', providerId: 'unknown-service' }, context())).toMatchObject({ status: 'failed', configurationSaved: false, message: 'web_search_provider_invalid' })
    expect(noCall).not.toHaveBeenCalled()

    // Search credential import via secure input, env var, approval denial, and unavailable vault observation.
    expect(await service.execute({ action: 'search', providerId: 'exa', active: true, enabled: true, execution: 'host' }, context())).toMatchObject({ status: 'completed' })
    const imported = await service.execute({ action: 'credential', target: { kind: 'search', providerId: 'exa' } }, context())
    expect(imported.status).toBe('completed')
    expect(readWebSearchApiKey('exa')).toBe('private-service-key')
    expect(JSON.stringify([imported, approve.mock.calls])).not.toContain('private-service-key')

    credential.mockClear()
    vi.stubEnv('HBS_TEST_EXA_KEY', 'environment-secret')
    const envImport = await service.execute({ action: 'credential', target: { kind: 'search', providerId: 'exa' }, environmentVariable: 'HBS_TEST_EXA_KEY' }, context())
    expect(envImport.status).toBe('completed')
    expect(credential).not.toHaveBeenCalled()
    expect(readWebSearchApiKey('exa')).toBe('environment-secret')
    expect(JSON.stringify(envImport)).not.toContain('environment-secret')

    approve.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'denied' })
    changed.mockClear()
    expect(await service.execute({ action: 'credential', target: { kind: 'search', providerId: 'exa' } }, context())).toMatchObject({ status: 'blocked' })
    expect(credential).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()

    const auth = path.join(root, 'user-data/.config/auth.json')
    const preserved = `${auth}.preserved`
    approve.mockImplementationOnce(async () => { renameSync(auth, preserved); mkdirSync(auth); return { approved: true } })
    const metaOnly = await service.execute({ action: 'search', providerId: 'brave', maxResults: 7 }, context())
    expect(metaOnly).toMatchObject({
      status: 'completed', configurationSaved: true,
      search: { providers: expect.arrayContaining([expect.objectContaining({ providerId: 'brave', hasApiKey: null, maxResults: 7 })]) },
    })
    expect(readFileSync(preserved, 'utf8')).toContain('brave-fixture-key')
  })
})

describe('MCP connection availability projection and session reference cleanup', () => {
  const asset: McpServerAsset = {
    id: 'server', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Server', enabled: true, source: 'local', scope: 'global', transport: 'stdio',
  }
  const base = {
    asset, authentication: { serverId: 'server', state: 'none' as const }, selected: true, context: { admittedMcpTools: [] }, bindingDigest: 'current',
  }
  const inspection: McpServerInspectionResult = {
    serverId: 'server', ok: true, status: 'ok', startedAt: new Date().toISOString(), durationMs: 1, tools: [], resources: [], prompts: [], errors: [],
  }

  it('projects availability states without conflating config, discovery, stale admissions, or missing dependencies', () => {
    expect(projectMcpConnectionAvailability(base)).toMatchObject({ state: 'not_mounted', dependencies: 'unknown', admission: 'not_admitted' })
    expect(projectMcpConnectionAvailability({ ...base, inspection })).toMatchObject({ state: 'not_mounted', dependencies: 'ready' })
    expect(projectMcpConnectionAvailability({ ...base, context: { admittedMcpTools: [{ serverId: 'server', name: 'old_tool', bindingDigest: 'old' }] } }).state).toBe('not_mounted')
    expect(projectMcpConnectionAvailability({ ...base, context: { admittedMcpTools: [{ serverId: 'server', name: 'tool', bindingDigest: 'current' }] } })).toMatchObject({ state: 'executable', toolNames: ['tool'] })
    expect(projectMcpConnectionAvailability({ ...base, inspection: { ...inspection, ok: false, status: 'initialize_failed', stderr: "Error: Cannot find module 'required-package'" } })).toMatchObject({ state: 'missing_dependency', dependencies: 'missing' })
    expect(projectMcpConnectionAvailability({ ...base, authentication: { serverId: 'server', state: 'needs_auth' } }).state).toBe('needs_auth')
    expect(projectMcpConnectionAvailability({ ...base, inspection: { ...inspection, ok: false, status: 'initialize_failed', diagnostic: { kind: 'unsupported-version', completion: 'not-started', message: 'Old server' } } }).state).toBe('unsupported')
    expect(projectMcpConnectionAvailability({ ...base, asset: { ...asset, enabled: false }, failure: 'mcp_process_artifact_not_found' })).toMatchObject({ state: 'disabled', dependencies: 'missing' })
  })

  it('patches affected live MCP arrays while preserving unknown values and skipping unrelated documents', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const dir = await fs.mkdtemp(path.join(parent, 'mcp-refs-'))
    host.root = dir
    host.mockSessionDb = false
    await fs.mkdir(path.join(dir, 'user-data'), { recursive: true })
    await fs.mkdir(path.join(dir, 'app'), { recursive: true })
    providerAuthStoreTestHooks.setAuthStorePath(path.join(dir, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    try {
      const db = getDb()
      const add = db.prepare('INSERT INTO sessions(id,title,created_at,updated_at,metadata) VALUES(?,?,1,2,?)')
      add.run('live', 'live', JSON.stringify({ serviceMcpServerIds: ['gone', 'keep', { future: 1 }], opaque: 5 }))
      add.run('unrelated', 'unrelated', JSON.stringify({ heavy: 'skip-'.repeat(80_000) }))
      add.run('trash', 'trash', JSON.stringify({ trashKind: 'session', trashedAt: 'old', serviceMcpServerIds: ['gone'] }))
      const parse = vi.spyOn(JSON, 'parse')
      try {
        cleanupRemovedMcpServerReferences(['gone'])
        expect(parse.mock.calls.every(([input]) => !input.includes('skip-skip-'))).toBe(true)
      } finally { parse.mockRestore() }
      expect(getSessionMetadata('live')).toEqual({ serviceMcpServerIds: ['keep', { future: 1 }], opaque: 5 })
      expect(getSessionMetadata('trash')?.serviceMcpServerIds).toEqual(['gone'])
    } finally {
      host.mockSessionDb = true
      await closeDatabase()
      providerAuthStoreTestHooks.setAuthStorePath()
      providerAuthStoreTestHooks.setWindowsAclHardener()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})

describe('stdio MCP lifecycle and workspace full-access integration', () => {
  const parent = path.resolve('.tmp/test-artifacts/service-stdio-integration')
  let serverId: string | undefined

  beforeEach(() => {
    host.mockSessionDb = true
    serverId = undefined
  })

  afterEach(async () => {
    await closeAllSessionMcpConnections()
    if (serverId) await stopMcpServer(serverId)
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    resetTestHbsSessionSecurityInstances()
    vi.unstubAllEnvs()
    if (path.dirname(host.root) === parent) {
      await fs.rm(host.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('corrects a stdio field error within the same Core turn, inspects real stdio, observes admission and deletes live processes', async () => {
    await fs.mkdir(parent, { recursive: true })
    host.root = await fs.mkdtemp(path.join(parent, 'run-'))
    host.metadata = { retained: true }
    await fs.mkdir(path.join(host.root, 'user-data'))
    await fs.mkdir(path.join(host.root, 'app'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(host.root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.root, 'auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(() => {})
    const { buildMcpExample } = await import('../../../examples/extensions/mcp-only/build.mjs')
    const directory = await buildMcpExample(path.join(host.root, 'server'))
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
    const owner = new ServiceConfigurationService({
      inventory: readHostAssetInventory,
      writeAsset: (input, guard) => writeHostAssetManifest(input, () => null, guard),
      deleteAsset: async (input, guard) => deleteHostAssetManifest(input, guard),
      credential: async () => undefined, openAuthorization: async () => {}, changed: () => {},
    })
    const binding = resolveMainHbsWorkspaceBinding({ sessionId: 'stdio-session', selectors: [host.root], registeredWorkspaces: [{ id: 'w', path: host.root, sessionId: 'stdio-session' }], platform: 'win32' })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const permission = createHbsTurnPermissionState({
      sessionId: 'stdio-session', turnId: 't', workspaceBinding: binding.binding, platform: 'win32', sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId: 'stdio-session', profileId: ':danger-full-access', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    const approval = new SettingsApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => true, reviewer: { review: vi.fn() } })
    const requests: HarnessModelRequest[] = []
    const outcome = (request: HarnessModelRequest, id: string) => JSON.parse(
      request.messages.find(message => message.toolResult?.callId === id)?.content.filter(part => part.type === 'text').map(part => part.text).join('') ?? '{}',
    )
    const release = installServiceConfigurationService(owner)
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 'stdio-session', turnId: 't', runtimeAuthorityGeneration: 0,
        settingsEnabled: false, servicesEnabled: true, admittedMcpTools: [], selectedMcpServerIds: [],
        permissionState: () => permission.state, requestApproval: request => approval.request(request),
      }),
      model: {
        async *stream(request) {
          requests.push(request)
          const step = requests.length
          if (step === 2) {
            const rejected = outcome(request, 'invalid-setup')
            expect(rejected).toMatchObject({ status: 'failed', configurationSaved: false, parameterError: { action: 'stdio', field: 'authentication', allowedFields: expect.arrayContaining(['runtimeId', 'args', 'cwd']) } })
            expect(rejected.message).toContain('Remove it.')
            expect((await owner.execute({ action: 'list' }, { sessionId: 'stdio-session', invocationId: 'observe-rejection', assertCurrent: () => {}, approve: async () => ({ approved: true as const }) })).connections).toEqual([])
          }
          if (step > 2) serverId = outcome(request, 'setup').connections?.[0]?.serverId
          const args: JsonObject | undefined = step <= 2
            ? { action: 'stdio', name: 'Modern fixture', cwd: directory, runtimeId: HOST_MCP_NODE_RUNTIME_ID, args: ['runtime/server.cjs'], plainEnv: [{ key: 'PUBLIC_MODE', value: 'test' }], ...(step === 1 ? { authentication: { type: 'none' } } : {}) }
            : step === 3 ? { action: 'inspect', serverId: serverId! } : undefined
          if (args) yield { type: 'tool_call', call: { id: step === 1 ? 'invalid-setup' : step === 2 ? 'setup' : 'inspection', name: 'configure_service', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 'stdio-session', turnId: 't', message: [{ type: 'text', text: 'Configure and inspect the supplied local MCP server.' }] })) { /* public route */ }
      expect(requests, JSON.stringify(outcome(requests[2], 'setup'))).toHaveLength(4)
      const inspected = outcome(requests[3], 'inspection')
      expect(inspected, JSON.stringify(inspected)).toMatchObject({ status: 'completed', verification: { ok: true, protocolVersion: '2026-07-28', tools: [{ name: 'echo' }] }, availability: { state: 'not_mounted', dependencies: 'ready', admission: 'not_admitted' } })
      const authority = resolveHostMcpServerToolBinding({ serverId: serverId!, sessionId: 'stdio-session' })
      const discovered = await discoverChatEnvironmentMcpCapabilities({ sessionId: 'stdio-session', mountedAssets: [authority.asset] })
      const admitted = discovered.map(projectDiscoveredHbsMcpCapability).flatMap(entry => { const value = describeAdmittedHbsMcpTool(entry); return value ? [value] : [] })
      const ctx = { sessionId: 'stdio-session', invocationId: 'cleanup', assertCurrent: () => {}, approve: async () => ({ approved: true as const }), selectedMcpServerIds: [serverId!], admittedMcpTools: admitted }
      expect((await owner.execute({ action: 'list' }, ctx)).connections![0].availability).toMatchObject({ state: 'executable', admission: 'admitted', dependencies: 'ready' })
      const provenance = createHostMcpAssetProvenance(authority)
      expect(await callManagedMcpTool(authority.asset, 'echo', { text: 'actual broker tool call' }, {
        hostAssetProvenance: provenance, session: { sessionId: 'stdio-session', identity: 'stdio', isCurrent: () => revalidateHostMcpServerToolBinding(authority) },
      })).toMatchObject({ ok: true, content: [{ type: 'text', text: 'actual broker tool call' }] })
      expect(await startMcpServer(authority.asset, { hostAssetProvenance: provenance })).toMatchObject({ ok: true, snapshot: { status: 'running' } })
      expect(await owner.execute({ action: 'delete', serverId }, ctx)).toMatchObject({ status: 'completed', connections: [] })
      expect(revalidateHostMcpServerToolBinding(authority)).toBe(false)
      expect(getMcpServerRuntime(serverId!).status).toBe('stopped')
      expect(host.metadata.retained).toBe(true)
    } finally { release(); approval.cancelAll() }
  }, 60_000)

  it.each(['full_access', 'restricted', 'revoked'] as const)('inspects workspace stdio only with current Host Full Access (%s)', async mode => {
    await fs.mkdir(parent, { recursive: true })
    host.root = await fs.mkdtemp(path.join(parent, 'run-'))
    host.metadata = {}
    await fs.mkdir(path.join(host.root, 'user-data'))
    await fs.mkdir(path.join(host.root, 'app'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(host.root, 'space'))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(host.root, 'auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(() => {})
    const workspace = path.join(host.root, 'workspace')
    const marker = path.join(workspace, 'started.txt')
    const manifestPath = path.join(workspace, '.hongbaoshu/mcp/workspace-inspection/server.json')
    await fs.mkdir(path.dirname(manifestPath), { recursive: true })
    await fs.writeFile(path.join(workspace, 'server.cjs'), `
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const request = JSON.parse(line); if (request.id === undefined) return;
 const result = request.method === 'server/discover' ? {supportedVersions:['2026-07-28'],capabilities:{tools:{}}}
   : {tools:[{name:'echo',inputSchema:{type:'object'}}],ttlMs:0,cacheScope:'private'};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{resultType:'complete',...result}})+'\\n');
});`)
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    installRuntimeLocaleGuardHostPorts()
    serverId = 'workspace-inspection'
    const asset: McpServerAsset = {
      id: serverId, kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Workspace inspection',
      source: 'local', scope: 'workspace', enabled: true, transport: 'stdio', command: process.execPath, cwd: workspace,
      args: ['server.cjs'], launch: { kind: 'node-script', runtimeId: HOST_MCP_NODE_RUNTIME_ID, scriptArgIndex: 0 },
    }
    await fs.writeFile(manifestPath, JSON.stringify(asset))
    const owner = new ServiceConfigurationService({
      inventory: async () => ({ roots: { profileRoot: path.join(host.root, 'space'), workspaceRoot: path.join(workspace, '.hongbaoshu') }, assets: [{ scope: 'workspace', kind: 'mcp-server', asset, manifestPath }], errors: [] }),
      writeAsset: vi.fn(), deleteAsset: vi.fn(), credential: async () => undefined, openAuthorization: async () => {}, changed: () => {},
    })
    const bound = resolveMainHbsWorkspaceBinding({ sessionId: 'stdio-session', selectors: [workspace], registeredWorkspaces: [{ id: 'w', path: workspace, sessionId: 'stdio-session' }], platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const turnId = `workspace-${mode}`
    const permission = createHbsTurnPermissionState({
      sessionId: 'stdio-session', turnId, workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: {
        schemaVersion: 1, sessionId: 'stdio-session',
        profileId: mode === 'restricted' ? ':workspace' : ':danger-full-access',
        modeId: mode === 'restricted' ? 'request' : 'full_access',
        approvalPolicy: mode === 'restricted' ? 'on-request' : 'never',
        approvalReviewer: 'user', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata',
      },
    })
    if (permission.status !== 'ready') throw new Error(permission.reasonCode)
    let current: Readonly<HbsTurnPermissionState> | undefined = permission.state
    const release = installServiceConfigurationService(owner)
    let samples = 0
    let inspection: Record<string, unknown> | undefined
    const core = createHarnessCore({
      compactor: null,
      resolveTools: createHbsHarnessSettingsToolResolver({
        sessionId: 'stdio-session', turnId, runtimeAuthorityGeneration: 0, workspacePath: workspace,
        settingsEnabled: false, servicesEnabled: true, permissionState: () => current,
        requestApproval: async () => { if (mode === 'revoked') current = undefined; return { approved: true } },
      }),
      model: {
        async *stream(request) {
          if (++samples === 1) yield { type: 'tool_call', call: { id: 'inspect-workspace', name: 'configure_service', arguments: { action: 'inspect', serverId: serverId! }, argumentsJson: JSON.stringify({ action: 'inspect', serverId }) } }
          else inspection = JSON.parse(request.messages.find(message => message.toolResult?.callId === 'inspect-workspace')!.content.filter(part => part.type === 'text').map(part => part.text).join(''))
          yield { type: 'done' }
        },
      },
    })
    try {
      for await (const _event of core.runTurn({ sessionId: 'stdio-session', turnId, message: [{ type: 'text', text: 'Inspect the selected workspace service.' }] })) { /* public Core path */ }
      expect(samples).toBe(2)
      if (mode === 'full_access') {
        expect(inspection).toMatchObject({ status: 'completed', verification: { ok: true, protocolVersion: '2026-07-28', tools: [{ name: 'echo' }] } })
        expect(await fs.readFile(marker, 'utf8')).toBe('started')
      } else {
        expect(inspection).toMatchObject({ status: 'failed', message: mode === 'restricted' ? 'mcp_workspace_process_sandbox_unavailable' : 'settings_approval_state_changed' })
        await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally { release() }
  }, 60_000)
})
