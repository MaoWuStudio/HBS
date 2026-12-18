// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessToolCall, type JsonObject } from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { loadConfig } from '../../config/config-store'
import { ProviderManagementService, installProviderManagementService } from '../../config/provider-management'
import { createHbsHarnessSettingsToolBinding, createHbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import { createDirectApiHostToolRuntimeHost } from '../../harness/runtime-control/direct-api-host-tool-runtime-host'
import { installRuntimeLocaleGuardHostPorts } from '../../harness/runtime-control/runtime-locale-guard'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createRuntimeCommandExecutionControlStore } from '../../sandbox/native/runtime-command-execution-control-store'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../../tools/permissions/test-support/create-turn-permission-state'
import { configureProviderNeutralCommandTaskHistoryRoot, shutdownProviderNeutralCommandServices } from '../../tools/runtime-command/provider-neutral-command-executor'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../../tools/runtime-command/runtime-command-broker-client'
import { createRuntimeCommandControlCoordinator } from '../../tools/runtime-command/runtime-command-control-coordinator'
import { initializeRuntimeCommandControlPlaneWithDependencies } from '../../tools/runtime-command/runtime-command-control-plane'
import { createRuntimeCommandExecutionCredentialFactory } from '../../tools/runtime-command/runtime-command-execution-credential'
import { createRuntimeCommandExecutionSupervisor, setRuntimeCommandExecutionSupervisor } from '../../tools/runtime-command/runtime-command-execution-supervisor'
import { initializeRuntimeCommandFactSpine, setRuntimeCommandFactSpineInitialization, shutdownRuntimeCommandFactSpine } from '../../tools/runtime-command/runtime-command-fact-coordinator'
import { createRuntimeCommandFactStore } from '../../tools/runtime-command/runtime-command-fact-store'
import { createRuntimeCommandOutboxProjector } from '../../tools/runtime-command/runtime-command-outbox-projector'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { ModelFetcher } from '../catalog/model-fetcher'
import { ProviderModelCatalogService, installProviderModelCatalogService } from '../catalog/provider-model-catalog'
import { installDirectApiHostToolRuntimePort } from '../direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { OllamaManagementService, type LocalModelContext } from './ollama-management'

const host = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    isPackaged: false,
    getPath: (key: string) => key === 'exe' ? process.execPath : path.join(host.root, 'user-data'),
    getAppPath: () => process.cwd(),
    getVersion: () => 'test',
  },
  net: { fetch: globalThis.fetch },
}).electronMock)
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => path.join(host.root, 'user-data'),
}))

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

function context(): LocalModelContext {
  return {
    sessionId: 's',
    invocationId: 'i',
    assertCurrent: () => {},
    approve: vi.fn<LocalModelContext['approve']>(async () => ({ approved: true })),
    availableToolNames: ['exec_command', 'control_command'],
    invokeTool: vi.fn<NonNullable<LocalModelContext['invokeTool']>>(async () => ({
      status: 'completed',
      content: [],
      metadata: { hbsProgramData: { status: 'backgrounded', session_id: 51 } },
    })),
  }
}

describe('Ollama lifecycle with existing command authority', () => {
  it('starts with one admitted command, quotes literal paths, and stops only its own session execution', async () => {
    const service = new OllamaManagementService(vi.fn(async () => { throw new Error('offline') }), 'win32'), ctx = context()
    const started = await service.execute({ action: 'start_server', executable: "C:\\Ollama's folder\\ollama.exe", modelDirectory: "F:\\models';Write-Output bad;#" }, ctx)
    expect(started).toMatchObject({ status: 'completed', verification: 'not_tested', command: { data: { session_id: 51 } } })
    const call = vi.mocked(ctx.invokeTool!).mock.calls[0]![0] as HarnessToolCall
    expect(call.name).toBe('exec_command')
    expect(call.arguments!.cmd).toContain("& 'C:\\Ollama''s folder\\ollama.exe' serve")
    expect(call.arguments!.cmd).toContain("$env:OLLAMA_MODELS='F:\\models'';Write-Output bad;#'")
    expect(await service.execute({ action: 'stop_server' }, { ...ctx, sessionId: 'other' })).toMatchObject({ status: 'failed', message: 'ollama_server_not_owned_by_session' })
    vi.mocked(ctx.invokeTool!).mockResolvedValueOnce({ status: 'completed', content: [], metadata: { hbsProgramData: { status: 'completed', exit_code: 0 } } })
    expect(await service.execute({ action: 'stop_server' }, ctx)).toMatchObject({ status: 'completed', serverStopped: true })
    expect(vi.mocked(ctx.invokeTool!).mock.calls[1]![0]).toMatchObject({ name: 'control_command', arguments: { session_id: 51, chars: '\u0003' } })
  })

  it('does not bypass a missing command capability or take ownership of an existing server', async () => {
    const fetch = vi.fn(async () => json({ version: 'test' })), service = new OllamaManagementService(fetch), ctx = context()
    expect(await service.execute({ action: 'start_server' }, ctx)).toMatchObject({ status: 'completed', serverOwned: false })
    expect(ctx.invokeTool).not.toHaveBeenCalled()
    expect(await service.execute({ action: 'pull', model: 'qwen3:1.7b' }, { ...ctx, availableToolNames: [] })).toMatchObject({ status: 'failed', message: 'ollama_command_tool_unavailable' })
    expect(await service.execute({ action: 'stop_server' }, ctx)).toMatchObject({ status: 'failed' })
  })

  it('retains a failed or uncertain command result without replay', async () => {
    const service = new OllamaManagementService(), ctx = context()
    vi.mocked(ctx.invokeTool!).mockResolvedValueOnce({ status: 'indeterminate', content: [{ type: 'text', text: 'lost execution receipt' }] })
    expect(await service.execute({ action: 'pull', model: 'qwen3:1.7b' }, ctx)).toMatchObject({ status: 'completion_unknown', command: { status: 'indeterminate' } })
    expect(ctx.invokeTool).toHaveBeenCalledTimes(1)
  })

  it('verifies actual loaded state after load and unload and distinguishes a rejected request', async () => {
    let loaded = false
    const fetch = vi.fn(async (resource, init) => {
      if (String(resource).endsWith('/api/generate')) { loaded = JSON.parse(String(init?.body)).keep_alive !== 0; return json({ done: true }) }
      return json({ models: loaded ? [{ name: 'small:latest' }] : [] })
    }) as unknown as typeof globalThis.fetch
    const service = new OllamaManagementService(fetch), ctx = context()
    expect(await service.execute({ action: 'load', model: 'small' }, ctx)).toMatchObject({ verified: true, modelLoaded: true })
    expect(await service.execute({ action: 'stop_model', model: 'small' }, ctx)).toMatchObject({ verified: true, modelLoaded: false })
    const denied = new OllamaManagementService(async () => json({ error: 'missing' }, 404))
    expect(await denied.execute({ action: 'load', model: 'missing' }, ctx)).toMatchObject({ status: 'failed', message: 'ollama_http_404: missing' })
  })

  it('leaves unknown effects observable and never silently repeats a network operation', async () => {
    const fetch = vi.fn(async () => { throw new Error('socket closed') }), service = new OllamaManagementService(fetch)
    expect(await service.execute({ action: 'load', model: 'small' }, context())).toMatchObject({ status: 'completion_unknown' })
    expect(fetch).toHaveBeenCalledTimes(1)
    const ctx: LocalModelContext = { ...context(), approve: vi.fn<LocalModelContext['approve']>(async () => ({ approved: false, status: 'denied', message: 'Denied' })) }
    expect(await service.execute({ action: 'stop_model', model: 'small' }, ctx)).toMatchObject({ status: 'blocked' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not turn local service management into arbitrary remote network access', async () => {
    const fetch = vi.fn(), service = new OllamaManagementService(fetch)
    expect(await service.execute({ action: 'status', endpoint: 'https://remote.example' }, context())).toMatchObject({ status: 'failed', message: 'ollama_local_endpoint_required' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not report an unloaded model from a malformed state response', async () => {
    const service = new OllamaManagementService(async resource => json(String(resource).endsWith('/api/generate') ? { done: true } : {}))
    expect(await service.execute({ action: 'stop_model', model: 'small' }, context())).toMatchObject({ status: 'completion_unknown', message: 'ollama_response_invalid' })
    expect(await service.execute({ action: 'status' }, context())).toMatchObject({ status: 'failed', message: 'ollama_response_invalid' })
  })
})

describe('Ollama live acceptance', () => {
  const releases: (() => void)[] = []

  afterEach(async () => {
    await shutdownProviderNeutralCommandServices()
    for (const release of releases.splice(0).reverse()) release()
    vi.unstubAllEnvs()
  })

  it.skipIf(!process.env.HBS_LIVE_OLLAMA_EXECUTABLE)('downloads a real model through admitted commands, connects, completes a Harness tool loop and stops', async () => {
    installRuntimeLocaleGuardHostPorts()
    const parent = path.resolve('.tmp/test-artifacts/ollama-live'); mkdirSync(parent, { recursive: true })
    host.root = mkdtempSync(path.join(parent, 'run-')); mkdirSync(path.join(host.root, 'user-data'), { recursive: true })
    configureProviderNeutralCommandTaskHistoryRoot(path.join(host.root, 'commands'))
    vi.stubEnv('HBS_LOCAL_SPACE_ROOT', path.join(host.root, 'space'))
    const database = new Database(path.join(host.root, 'command-facts.db'))
    const factStore = createRuntimeCommandFactStore(database), controlStore = createRuntimeCommandExecutionControlStore(database)
    // Isolated test lease tokens only. Production uses Electron safeStorage; this fixture tests process/command ownership, not OS secret protection.
    const credentialFactory = createRuntimeCommandExecutionCredentialFactory({ protector: { isAvailable: () => true, encrypt: value => Buffer.from(value), decrypt: value => value.toString() } })
    const client = createRuntimeCommandBrokerClient({ paths: createProductionRuntimeCommandBrokerPathResolver({ moduleDir: path.join(process.env.HBS_LIVE_NATIVE_ROOT ?? process.cwd(), 'dist-electron'), localAppData: host.root, isPackaged: false }) })
    const supervisor = createRuntimeCommandExecutionSupervisor({ client, controlStore })
    const projector = createRuntimeCommandOutboxProjector({ store: factStore, ledger: { appendRuntimeCommandLifecycleRecord: record => ({ accepted: [record], duplicates: [], denied: [], skipped: [] }) } })
    const ready = initializeRuntimeCommandControlPlaneWithDependencies({
      factStore,
      projector,
      credentialFactory,
      supervisor,
      controlCoordinator: createRuntimeCommandControlCoordinator({ factStore, controlStore, credentialFactory, reconnector: client }),
      initializeFactSpine: initializeRuntimeCommandFactSpine,
      setSupervisor: setRuntimeCommandExecutionSupervisor,
    })
    setRuntimeCommandFactSpineInitialization(ready)
    expect(await ready).toMatchObject({ status: 'ready' })
    releases.push(() => { shutdownRuntimeCommandFactSpine(); setRuntimeCommandExecutionSupervisor(undefined); void client.shutdownOwner(); database.close() })
    const sessionId = 'ollama-live', workspaceId = 'ollama-workspace', workspacePath = host.root
    const workspaces = [{ id: workspaceId, path: workspacePath, name: 'Ollama verification', branch: '', sessionId }]
    releases.push(installWorkspaceFilesystemAuthorityPort(createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })))
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    releases.push(installProviderManagementService(new ProviderManagementService({ changed: () => {}, readSelection: () => null, selectModel: () => { throw new Error('not_requested') } })))
    const fetcher = new ModelFetcher()
    releases.push(installProviderModelCatalogService(new ProviderModelCatalogService({ fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config), storage: { read: () => null, write: () => {} } })))
    const endpoint = process.env.HBS_LIVE_OLLAMA_ENDPOINT ?? 'http://127.0.0.1:11439', model = process.env.HBS_LIVE_OLLAMA_MODEL ?? 'qwen3:1.7b'
    const executable = process.env.HBS_LIVE_OLLAMA_EXECUTABLE!, modelDirectory = process.env.HBS_LIVE_OLLAMA_MODEL_DIR ?? path.join(host.root, 'models')
    let sequence = 0
    const reports: unknown[] = []
    const perform = async (name: string, args: JsonObject) => {
      const turnId = `ollama-turn-${++sequence}`
      const workspace = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspacePath], platform: 'win32', registeredWorkspaces: workspaces })
      if (workspace.status !== 'ready') throw new Error(workspace.reasonCode)
      const permission = createHbsTurnPermissionState({ sessionId, turnId, workspaceBinding: workspace.binding, selection: { schemaVersion: 1, sessionId, profileId: ':danger-full-access', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: process.env })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      const binding = createHbsHarnessWorkspaceRuntimeToolBinding({
        sessionId,
        turnId,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
        permissionState: permission.state,
        executionContext: issueMainOwnedWorkspaceContext({ loadWorkspaces: () => workspaces }, { workspaceId, folderPath: workspacePath, accessMode: 'workspace-write', sessionId, actor: 'main-agent', persistence: 'runtime' }),
        workspacePath,
        capabilityEntries: ['run_command', 'task_output'].map(createBuiltinCapability),
        executableToolNames: ['run_command', 'task_output'],
        requestCommandApproval: async () => ({ status: 'denied', reasonCode: 'unexpected_approval', message: 'Expected explicit full access for this acceptance.' }),
        recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
      })
      const managed = createHbsHarnessSettingsToolBinding({
        sessionId,
        turnId,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
        permissionState: () => permission.state,
        settingsEnabled: false,
        providerManagementEnabled: true,
        localModelsEnabled: true,
        workspaceBinding: binding,
        workspacePath,
        requestApproval: async () => ({ approved: true }),
      })
      let sampled = false, result: unknown
      const core = createHarnessCore({
        compactor: null,
        resolveTools: managed.resolveTools,
        model: {
          async *stream() {
            if (!sampled) { sampled = true; yield { type: 'tool_call', call: { id: 'operation', name, arguments: args, argumentsJson: JSON.stringify(args) } } }
            else yield { type: 'text_delta', delta: 'Observed.' }
            yield { type: 'done' }
          },
        },
      })
      for await (const event of core.runTurn({ sessionId, turnId, message: [{ type: 'text', text: 'Run the authorized isolated Ollama lifecycle acceptance.' }] })) {
        if (event.type === 'tool_result' && event.call.id === 'operation') result = event.result.metadata?.hbsProgramData ?? JSON.parse(event.result.content.filter(part => part.type === 'text').map(part => part.text).join(''))
      }
      reports.push({ name, action: args.action, result }); writeFileSync(path.join(host.root, 'results.json'), JSON.stringify(reports, null, 2))
      return result as Record<string, unknown>
    }
    let serverStarted = false
    try {
      const started = await perform('manage_ollama', { action: 'start_server', endpoint, executable, modelDirectory })
      expect(started, JSON.stringify(started)).toMatchObject({ status: 'completed' })
      serverStarted = true
      const pulled = await perform('manage_ollama', { action: 'pull', endpoint, executable, model })
      expect(pulled, JSON.stringify(pulled)).toMatchObject({ status: 'completed' })
      let command = (pulled.command as { data?: Record<string, unknown> })?.data
      while (command?.status === 'backgrounded' && typeof command.session_id === 'number') {
        command = await perform('control_command', { session_id: command.session_id, chars: '', yield_time_ms: 1000 })
      }
      const status = await perform('manage_ollama', { action: 'status', endpoint })
      expect(status, JSON.stringify(status)).toMatchObject({ status: 'completed', models: expect.arrayContaining([expect.objectContaining({ name: model })]) })
      expect(await perform('manage_ollama', { action: 'connect', endpoint, provider: 'ollama-acceptance', model })).toMatchObject({ status: 'completed' })
      expect(loadConfig().providers['ollama-acceptance'].baseUrl).toBe(endpoint + '/v1')
      expect(await perform('configure_provider', { action: 'models', provider: 'ollama-acceptance' })).toMatchObject({ status: 'completed', catalog: { models: expect.arrayContaining([expect.objectContaining({ id: model })]) } })
      const verified = await perform('manage_ollama', { action: 'verify', endpoint, model })
      expect(verified, JSON.stringify(verified)).toMatchObject({ status: 'completed', verification: { ok: true } })
      expect(await perform('manage_ollama', { action: 'stop_model', endpoint, model })).toMatchObject({ status: 'completed', verified: true, modelLoaded: false })
    } finally {
      if (serverStarted) {
        const stopped = await perform('manage_ollama', { action: 'stop_server', endpoint })
        expect(stopped, JSON.stringify(stopped)).toMatchObject({ status: 'completed', serverStopped: true })
      }
      console.log('Ollama acceptance evidence:', path.join(host.root, 'results.json'))
    }
  }, 900_000)
})
