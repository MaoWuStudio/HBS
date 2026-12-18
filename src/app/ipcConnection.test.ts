// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  parseConfigAckPayload,
  type ConfigAckPayload,
} from '@shared/chat/workbenchMessageProtocol'
import type { PlanOperationOwner, PlanUpdatePayload } from '@shared/chat/workbenchProtocol'
import { translate } from '@shared/i18n/core'
import { PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS } from '@shared/providers/providerModelCatalog'
import { runSerializedMainWorkspaceMutation } from '@/features/workspace/workspaceMainActivation'
import {
  buildUpdatedModelCatalog,
  buildWelcomeModelCatalog,
  type WorkbenchModelsUpdatePayload,
  type WorkbenchWelcomePayload,
} from '@/hooks/workbenchBridgeModelCatalog'
import { useWorkbenchStore } from '@/store'
import { IpcConnection } from './ipcConnection'

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')

function restoreWindow() {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
}

function setWorkbenchWindow(workbench: Record<string, unknown>) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { workbench },
  })
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('IpcConnection model lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    restoreWindow()
  })

  it('receives a Host model selection through the preload payload without re-saving or refreshing unrelated channels', async () => {
    const previous = useWorkbenchStore.getState()
    const fetchAllModels = vi.fn(async () => ({}))
    let publish: (data: ConfigAckPayload) => void = () => {}
    useWorkbenchStore.setState({
      currentSessionId: 'managed',
      selectedModel: 'old',
      selectedBackendType: 'native_agent',
      sessions: [{
        id: 'managed',
        title: 'managed',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 0,
        metadata: { preserved: true },
      }],
    })
    setWorkbenchWindow({
      onChatResponse: () => () => {},
      onConfigAck: (callback: typeof publish) => { publish = callback; return () => {} },
      onCliStatusUpdate: () => () => {},
      loadConfig: async () => ({ providers: {} }),
      loadWorkspaces: async () => [],
      getPlanProjectPath: async () => null,
      fetchAllModels,
    })
    const connection = new IpcConnection()
    try {
      connection.connect()
      await flushMicrotasks()
      const calls = fetchAllModels.mock.calls.length
      const payload = parseConfigAckPayload({
        success: true,
        message: 'saved',
        modelCatalogInvalidated: false,
        modelSelection: {
          sessionId: 'managed',
          provider: 'local',
          model: 'small',
          selectionId: 'api_local::small',
          updatedAt: 2,
        },
      })
      expect(payload).not.toBeNull()
      publish(payload!)
      expect(useWorkbenchStore.getState().selectedModel).toBe('api_local::small')
      expect(useWorkbenchStore.getState().sessions[0]?.metadata).toMatchObject({
        preserved: true,
        preferredApiProvider: 'local',
      })
      expect(fetchAllModels).toHaveBeenCalledTimes(calls)
    } finally {
      connection.disconnect()
      useWorkbenchStore.setState(previous, true)
    }
  })

  it('loads models before the startup CLI push and still refreshes after CLI status changes', async () => {
    const first = deferred<Record<string, Array<{ id: string; name: string }>>>()
    const fetchAllModels = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({})
    let publishCliStatus: (results: unknown[]) => void = () => {}
    setWorkbenchWindow({
      onChatResponse: () => () => {},
      onConfigAck: () => () => {},
      onCliStatusUpdate: (callback: typeof publishCliStatus) => { publishCliStatus = callback; return () => {} },
      loadConfig: async () => ({ providers: {} }),
      loadWorkspaces: async () => [],
      getPlanProjectPath: async () => null,
      fetchAllModels,
    })
    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()
    expect(fetchAllModels).toHaveBeenCalledExactlyOnceWith({ force: false })
    publishCliStatus([])
    await flushMicrotasks()
    expect(fetchAllModels).toHaveBeenCalledTimes(1)
    first.resolve({ openai: [{ id: 'ready', name: 'Ready model' }] })
    await flushMicrotasks()
    expect(messages.filter((message) => message.type === 'models_update')).toEqual([
      expect.objectContaining({ models: { openai: [{ id: 'ready', name: 'Ready model' }] } }),
    ])
    publishCliStatus([])
    await vi.advanceTimersByTimeAsync(800)
    expect(fetchAllModels).toHaveBeenCalledTimes(2)
    expect(fetchAllModels).toHaveBeenLastCalledWith({ force: false })
    connection.disconnect()
  })

  it('refreshes only for model-affecting config ACKs and coalesces an ACK burst', async () => {
    const listeners: { configAck?: (ack: ConfigAckPayload) => void } = {}
    const fetchAllModels = vi.fn(async () => ({
      openai: [{ id: 'model-1', name: 'Model 1' }],
    }))
    const loadConfig = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({ providers: {} }))
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn((callback: (ack: ConfigAckPayload) => void) => {
        listeners.configAck = callback
        return () => {}
      }),
      loadConfig,
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
      fetchAllModels,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    expect(fetchAllModels).toHaveBeenCalledWith({ force: false })
    await vi.waitFor(() => expect(messages.some((message) => message.type === 'models_update')).toBe(true))
    fetchAllModels.mockClear()
    messages.length = 0

    listeners.configAck?.({
      success: true,
      message: 'runtime policy saved',
      modelCatalogInvalidated: false,
    })
    await flushMicrotasks()
    expect(fetchAllModels).not.toHaveBeenCalled()

    loadConfig.mockResolvedValue({
      providers: { openai: { modelAllowlist: [], modelAllowlistMode: 'explicit' } },
    })
    listeners.configAck?.({ success: true, message: 'provider saved', modelCatalogInvalidated: true })
    listeners.configAck?.({ success: true, message: 'provider saved', modelCatalogInvalidated: true })
    await flushMicrotasks()

    expect(fetchAllModels).toHaveBeenCalledTimes(1)
    expect(fetchAllModels).toHaveBeenCalledWith({ force: false })
    expect(messages.filter((message) => message.type === 'models_update')).toHaveLength(1)
    expect(messages.find((message) => message.type === 'models_update')?.providers).toContainEqual(
      expect.objectContaining({
        name: 'openai',
        modelAllowlist: [],
        modelAllowlistMode: 'explicit',
      }),
    )
    connection.disconnect()
  })

  it('allows a new connection to refresh while an old request settles and drops the old result', async () => {
    const oldModels = deferred<Record<string, Array<{ id: string; name: string }>>>()
    const fetchAllModels = vi.fn()
      .mockImplementationOnce(() => oldModels.promise)
      .mockResolvedValueOnce({ openai: [{ id: 'new-model', name: 'New model' }] })
    const cleanupChat = vi.fn()
    const cleanupConfig = vi.fn()
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => cleanupChat),
      onConfigAck: vi.fn(() => cleanupConfig),
      loadConfig: vi.fn(async () => ({ providers: {} })),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
      fetchAllModels,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    await vi.waitFor(() => expect(fetchAllModels).toHaveBeenCalledTimes(1))
    connection.reconnect()
    await flushMicrotasks()
    await vi.waitFor(() => expect(messages.some((message) => message.type === 'models_update')).toBe(true))

    expect(fetchAllModels).toHaveBeenCalledTimes(2)
    expect(messages.filter((message) => message.type === 'models_update')).toEqual([
      expect.objectContaining({
        models: { openai: [{ id: 'new-model', name: 'New model' }] },
      }),
    ])

    oldModels.resolve({ openai: [{ id: 'old-model', name: 'Old model' }] })
    await flushMicrotasks()
    expect(messages.some((message) => JSON.stringify(message).includes('old-model'))).toBe(false)
    expect(cleanupChat).toHaveBeenCalledOnce()
    expect(cleanupConfig).toHaveBeenCalledOnce()
    connection.disconnect()
  })

  it('publishes a successful empty model catalog as an authoritative replacement', async () => {
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({ providers: {} })),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
      fetchAllModels: vi.fn(async () => ({})),
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await vi.waitFor(() => expect(messages.some((message) => message.type === 'models_update')).toBe(true))

    expect(messages.filter((message) => message.type === 'models_update')).toEqual([
      expect.objectContaining({ models: {} }),
    ])
    connection.disconnect()
  })

  it('publishes selected keyless local models while retaining API and OAuth credential requirements', async () => {
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({
        providers: {
          'local-11434': {
            displayName: '本地模型',
            authType: 'api_key',
            baseUrl: 'http://localhost:11434/v1',
            apiKeys: [],
            defaultModel: 'llama3.2:latest',
            modelAllowlist: ['llama3.2:latest'],
            modelAllowlistMode: 'explicit',
          },
          'remote-relay': { authType: 'api_key', baseUrl: 'https://relay.example/v1', apiKeys: [] },
          anthropic: { authType: 'api_key', baseUrl: 'http://localhost:8082', apiKeys: [] },
          'remote-keyed': { authType: 'api_key', baseUrl: 'https://keyed.example/v1', apiKeys: [{ configured: true, enabled: true }] },
          'remote-disabled': { authType: 'api_key', baseUrl: 'https://disabled.example/v1', apiKeys: [{ configured: true, enabled: false }] },
          'oauth-local': { authType: 'oauth', baseUrl: 'http://localhost:8083/v1', oauthConfigured: false, apiKeys: [{ configured: true }] },
          'openai-codex': { authType: 'oauth', baseUrl: 'http://localhost:8084', oauthConfigured: true, apiKeys: [] },
          xai: { authType: 'api_key', baseUrl: 'http://localhost:8085/v1', apiKeys: [] },
        },
      })),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
      fetchAllModels: vi.fn(async () => ({
        'api:local-11434': [
          { id: 'llama3.2:latest', displayName: 'llama3.2:latest', catalogDefaultEnabled: true },
          { id: 'new-local-model', displayName: 'New local model', catalogDefaultEnabled: false },
        ],
        'api:remote-relay': [{ id: 'unconfigured-relay', displayName: 'Relay' }],
        'api:anthropic': [{ id: 'unconfigured-anthropic', displayName: 'Claude' }],
        'api:remote-keyed': [{ id: 'remote-model', displayName: 'Remote model', catalogDefaultEnabled: true }],
        'api:remote-disabled': [{ id: 'disabled-key-model', displayName: 'Disabled' }],
        'api:oauth-local': [{ id: 'unsigned-oauth-model', displayName: 'Unsigned' }],
        'api:openai-codex': [{ id: 'signed-in-model', displayName: 'Subscription', catalogDefaultEnabled: true }],
        'api:xai': [{ id: 'unconfigured-grok', displayName: 'Grok' }],
      })),
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await vi.waitFor(() => expect(messages.some((message) => message.type === 'models_update')).toBe(true))

    const update = messages.find((message) => message.type === 'models_update') as unknown as WorkbenchModelsUpdatePayload
    const welcome = messages.find((message) => message.type === 'welcome') as unknown as WorkbenchWelcomePayload
    for (const payload of [welcome, update]) {
      expect(Object.fromEntries(payload.providers!.map((provider) => [provider.name, provider.configured])))
        .toMatchObject({
          'local-11434': true,
          'remote-relay': false,
          anthropic: false,
          'remote-keyed': true,
          'remote-disabled': false,
          'oauth-local': false,
          'openai-codex': true,
          xai: false,
        })
    }
    expect(buildWelcomeModelCatalog(welcome).availableModels).toEqual([
      expect.objectContaining({ id: 'api_local-11434::llama3.2:latest', providerId: 'local-11434', sourceKind: 'local' }),
    ])
    const chatCatalog = buildUpdatedModelCatalog(update, [])
    expect(chatCatalog.availableModels).toEqual([
      expect.objectContaining({ id: 'api_local-11434::llama3.2:latest', sourceKind: 'local' }),
      expect.objectContaining({ id: 'api_remote-keyed::remote-model', sourceKind: 'api' }),
      expect.objectContaining({ id: 'api_openai-codex::signed-in-model', sourceKind: 'subscription' }),
    ])
    expect(chatCatalog.modelCatalog.map((model) => model.modelId)).toEqual([
      'llama3.2:latest',
      'new-local-model',
      'remote-model',
      'signed-in-model',
    ])
    connection.disconnect()
  })

  it('re-evaluates keyless availability after saving an endpoint change in either direction', async () => {
    let configAck!: (ack: ConfigAckPayload) => void
    let baseUrl = 'https://remote.example/v1'
    const fetchAllModels = vi.fn(async () => ({
      'api:local-service': [{ id: 'local-chat', displayName: 'Local chat', catalogDefaultEnabled: true }],
    }))
    setWorkbenchWindow({
      onChatResponse: () => () => {},
      onConfigAck: (callback: typeof configAck) => { configAck = callback; return () => {} },
      loadConfig: async () => ({ providers: { 'local-service': { authType: 'api_key', apiKeys: [], baseUrl } } }),
      loadWorkspaces: async () => [],
      getPlanProjectPath: async () => null,
      fetchAllModels,
    })
    const connection = new IpcConnection()
    const updates: WorkbenchModelsUpdatePayload[] = []
    connection.onMessage = (message) => {
      if (message.type === 'models_update') updates.push(message as unknown as WorkbenchModelsUpdatePayload)
    }
    connection.connect()
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect(buildUpdatedModelCatalog(updates[0], []).availableModels).toEqual([])

    baseUrl = 'http://127.0.0.1:1234/v1'
    configAck({ success: true, message: 'provider saved', modelCatalogInvalidated: true })
    await vi.waitFor(() => expect(updates).toHaveLength(2))
    const localModels = buildUpdatedModelCatalog(updates[1], []).availableModels
    expect(localModels).toEqual([expect.objectContaining({ id: 'api_local-service::local-chat', sourceKind: 'local' })])
    expect(fetchAllModels).toHaveBeenLastCalledWith({ force: false })

    baseUrl = 'https://remote.example/v1'
    configAck({ success: true, message: 'provider saved', modelCatalogInvalidated: true })
    await vi.waitFor(() => expect(updates).toHaveLength(3))
    expect(buildUpdatedModelCatalog(updates[2], [], localModels).availableModels).toEqual([])
    connection.disconnect()
  })

  it('does not publish welcome state from a connection that was unmounted', async () => {
    const config = deferred<{ providers: Record<string, unknown> }>()
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(() => config.promise),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    connection.disconnect()
    config.resolve({ providers: {} })
    await flushMicrotasks()

    expect(messages).toEqual([])
  })

  it('keeps exactly one listener set across 100 reconnects and tolerates a throwing cleanup', async () => {
    let activeChatListeners = 0
    let activeConfigListeners = 0
    let peakChatListeners = 0
    let peakConfigListeners = 0
    const subscribe = (kind: 'chat' | 'config') => {
      if (kind === 'chat') {
        activeChatListeners += 1
        peakChatListeners = Math.max(peakChatListeners, activeChatListeners)
      } else {
        activeConfigListeners += 1
        peakConfigListeners = Math.max(peakConfigListeners, activeConfigListeners)
      }
      let cleaned = false
      return () => {
        if (cleaned) return
        cleaned = true
        if (kind === 'chat') activeChatListeners -= 1
        else activeConfigListeners -= 1
      }
    }
    const onChatResponse = vi.fn(() => subscribe('chat'))
    const onConfigAck = vi.fn(() => subscribe('config'))
    setWorkbenchWindow({
      onChatResponse,
      onConfigAck,
      loadConfig: vi.fn(async () => ({ providers: {} })),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
    })

    const connection = new IpcConnection()
    connection.connect()
    for (let index = 0; index < 100; index += 1) {
      connection.reconnect()
    }
    await flushMicrotasks()

    expect(peakChatListeners).toBe(1)
    expect(peakConfigListeners).toBe(1)
    expect(activeChatListeners).toBe(1)
    expect(activeConfigListeners).toBe(1)
    expect(onChatResponse).toHaveBeenCalledTimes(101)
    expect(onConfigAck).toHaveBeenCalledTimes(101)
    connection.disconnect()
    expect(activeChatListeners).toBe(0)
    expect(activeConfigListeners).toBe(0)

    const cleanupConfig = vi.fn()
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {
        throw new Error('listener already destroyed')
      }),
      onConfigAck: vi.fn(() => cleanupConfig),
      loadConfig: vi.fn(async () => ({ providers: {} })),
      loadWorkspaces: vi.fn(async () => []),
      getPlanProjectPath: vi.fn(async () => null),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const faultyConnection = new IpcConnection()
    faultyConnection.connect()
    expect(() => faultyConnection.disconnect()).not.toThrow()
    expect(cleanupConfig).toHaveBeenCalledOnce()
    expect(faultyConnection.status).toBe('disconnected')
    expect(warn).toHaveBeenCalledWith('[IPC] listener cleanup failed:', expect.any(Error))
  })

  it('reads background changes, checks at six hours, forces manual refresh, and cleans its timer', async () => {
    let updated = () => {}
    const cleanup = vi.fn()
    const getModalitySettings = vi.fn(async () => ({}))
    const fetchAllModels = vi.fn(async () => ({}))
    setWorkbenchWindow({
      getModalitySettings,
      onChatResponse: () => () => {},
      onConfigAck: () => () => {},
      onModelCatalogUpdated: (callback: () => void) => { updated = callback; return cleanup },
      loadConfig: async () => ({ providers: {} }),
      loadWorkspaces: async () => [],
      getPlanProjectPath: async () => null,
      fetchAllModels,
    })
    const connection = new IpcConnection()
    connection.connect()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(6000)
    fetchAllModels.mockClear()
    getModalitySettings.mockClear()
    updated()
    await flushMicrotasks()
    expect(getModalitySettings).toHaveBeenCalledOnce()
    expect(fetchAllModels).toHaveBeenCalledExactlyOnceWith({ force: false })
    fetchAllModels.mockClear()
    await vi.advanceTimersByTimeAsync(PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS - 6000)
    expect(fetchAllModels).toHaveBeenCalledExactlyOnceWith({ force: false })
    await connection.refreshModels()
    expect(fetchAllModels).toHaveBeenLastCalledWith({ force: true })
    connection.disconnect()
    fetchAllModels.mockClear()
    updated()
    await vi.advanceTimersByTimeAsync(PROVIDER_MODEL_CATALOG_REFRESH_INTERVAL_MS)
    expect(fetchAllModels).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('re-reads after an update arriving while an earlier model read is in flight', async () => {
    const pending = deferred<Record<string, unknown[]>>()
    let updated = () => {}
    const fetchAllModels = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ openai: [{ id: 'latest' }] })
    setWorkbenchWindow({
      onChatResponse: () => () => {},
      onConfigAck: () => () => {},
      onModelCatalogUpdated: (callback: () => void) => { updated = callback; return () => {} },
      loadConfig: async () => ({ providers: {} }),
      loadWorkspaces: async () => [],
      getPlanProjectPath: async () => null,
      fetchAllModels,
    })
    const connection = new IpcConnection()
    const messages: unknown[] = []
    connection.onMessage = (message) => messages.push(message)
    connection.connect()
    await flushMicrotasks()
    updated()
    pending.resolve({})
    await flushMicrotasks()
    expect(fetchAllModels).toHaveBeenCalledTimes(2)
    expect(messages.at(-1)).toMatchObject({ type: 'models_update', models: { openai: [{ id: 'latest' }] } })
    connection.disconnect()
  })
})

describe('IPC workspace list hydration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    restoreWindow()
  })

  it.each([false, true])(
    'publishes registered folders while the active-project read is pending (newer selection=%s)',
    async (newerSelection) => {
      const workspace = { id: 'workspace-one', name: 'Workspace', path: 'D:\\workspace', branch: 'main' }
      const active = deferred<string>()
      setWorkbenchWindow({
        onChatResponse: vi.fn(() => () => {}),
        onConfigAck: vi.fn(() => () => {}),
        loadConfig: vi.fn(async () => ({})),
        loadWorkspaces: vi.fn(async () => [workspace]),
        getPlanProjectPath: vi.fn(() => active.promise),
      })
      const connection = new IpcConnection()
      const messages: Array<Record<string, unknown>> = []
      connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
      connection.connect()
      await flushMicrotasks()
      expect(messages.filter((message) => message.type === 'workspace_list')).toEqual([
        { type: 'workspace_list', workspaces: [workspace] },
      ])

      if (newerSelection) await runSerializedMainWorkspaceMutation(async () => undefined)
      active.resolve(workspace.path)
      await flushMicrotasks()
      const delayed = messages.filter((message) => message.type === 'workspace_list').slice(1)
      expect(delayed).toEqual(
        newerSelection ? [] : [{ type: 'workspace_list', activeProjectPath: workspace.path }],
      )
      connection.disconnect()
    },
  )

  it('carries the current Main project path on both initial and refreshed lists', async () => {
    const defaultWorkspace = { id: 'workspace-default-local', name: 'Default workspace', path: 'C:\\workspace\\default', branch: 'main' }
    const selectedWorkspace = { id: 'workspace-selected', name: 'Selected workspace', path: 'D:\\workspace\\selected', branch: 'main' }
    let activeProjectPath = selectedWorkspace.path
    const getPlanProjectPath = vi.fn(async () => activeProjectPath)
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces: vi.fn(async () => [defaultWorkspace, selectedWorkspace]),
      getPlanProjectPath,
      getWorkspaceStatus: vi.fn(async (workspacePath: string) => ({
        branch: workspacePath === selectedWorkspace.path ? 'feature' : 'main',
        isGitRepo: true,
        hasChanges: false,
        changedFiles: 0,
        stagedFiles: 0,
        ahead: 0,
        behind: 0,
      })),
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    expect(messages.filter((message) => message.type === 'workspace_list')).toEqual([{
      type: 'workspace_list',
      workspaces: [defaultWorkspace, selectedWorkspace],
      activeProjectPath: selectedWorkspace.path,
    }])

    activeProjectPath = defaultWorkspace.path
    await vi.advanceTimersByTimeAsync(1_800)
    await flushMicrotasks()

    const workspaceMessages = messages.filter((message) => message.type === 'workspace_list')
    expect(workspaceMessages).toHaveLength(2)
    expect(workspaceMessages[1]).toMatchObject({
      type: 'workspace_list',
      activeProjectPath: defaultWorkspace.path,
      workspaces: [
        expect.objectContaining({ id: defaultWorkspace.id, branch: 'main' }),
        expect.objectContaining({ id: selectedWorkspace.id, branch: 'feature' }),
      ],
    })
    expect(getPlanProjectPath).toHaveBeenCalledTimes(2)
    connection.disconnect()
  })

  it('refreshes statuses from the latest registry when workspaces change during the delay', async () => {
    const defaultWorkspace = { id: 'workspace-default-local', name: 'Default workspace', path: 'C:\\workspace\\default', branch: 'main' }
    const removedWorkspace = { id: 'workspace-removed', name: 'Removed workspace', path: 'D:\\workspace\\removed', branch: 'main' }
    const addedWorkspace = { id: 'workspace-added', name: 'Added workspace', path: 'E:\\workspace\\added', branch: 'main' }
    let persistedWorkspaces = [defaultWorkspace, removedWorkspace]
    const loadWorkspaces = vi.fn(async () => persistedWorkspaces)
    const getWorkspaceStatus = vi.fn(async (workspacePath: string) => ({
      branch: workspacePath === addedWorkspace.path ? 'new-branch' : 'main',
      isGitRepo: true,
      hasChanges: false,
      changedFiles: 0,
      stagedFiles: 0,
      ahead: 0,
      behind: 0,
    }))
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces,
      getPlanProjectPath: vi.fn(async () => addedWorkspace.path),
      getWorkspaceStatus,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    persistedWorkspaces = [defaultWorkspace, addedWorkspace]
    await vi.advanceTimersByTimeAsync(1_800)
    await flushMicrotasks()

    const workspaceMessages = messages.filter((message) => message.type === 'workspace_list')
    expect(workspaceMessages).toHaveLength(2)
    expect(workspaceMessages[1]).toMatchObject({
      activeProjectPath: addedWorkspace.path,
      workspaces: [
        expect.objectContaining({ id: defaultWorkspace.id }),
        expect.objectContaining({ id: addedWorkspace.id, branch: 'new-branch' }),
      ],
    })
    expect(workspaceMessages[1]?.workspaces).not.toContainEqual(
      expect.objectContaining({ id: removedWorkspace.id }),
    )
    expect(loadWorkspaces).toHaveBeenCalledTimes(3)
    expect(getWorkspaceStatus).toHaveBeenCalledTimes(2)
    expect(getWorkspaceStatus).not.toHaveBeenCalledWith(removedWorkspace.path)
    connection.disconnect()
  })

  it('merges status results onto the final registry when it changes during refresh', async () => {
    const originalWorkspace = { id: 'workspace-original', name: 'Original workspace', path: 'D:\\workspace\\original', branch: 'main' }
    const addedWorkspace = { id: 'workspace-added-during-refresh', name: 'Added workspace', path: 'E:\\workspace\\added-during-refresh', branch: 'new' }
    let persistedWorkspaces = [originalWorkspace]
    const status = deferred<Record<string, unknown>>()
    const getWorkspaceStatus = vi.fn(() => status.promise)
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces: vi.fn(async () => persistedWorkspaces),
      getPlanProjectPath: vi.fn(async () => addedWorkspace.path),
      getWorkspaceStatus,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(1_800)
    await vi.waitFor(() => expect(getWorkspaceStatus).toHaveBeenCalledOnce())
    persistedWorkspaces = [originalWorkspace, addedWorkspace]
    status.resolve({ branch: 'refreshed', isGitRepo: true })
    await flushMicrotasks()

    const workspaceMessages = messages.filter((message) => message.type === 'workspace_list')
    expect(workspaceMessages).toHaveLength(2)
    expect(workspaceMessages[1]).toMatchObject({
      activeProjectPath: addedWorkspace.path,
      workspaces: [
        expect.objectContaining({ id: originalWorkspace.id, branch: 'refreshed' }),
        expect.objectContaining({ id: addedWorkspace.id, branch: 'new' }),
      ],
    })
    connection.disconnect()
  })

  it('drops an in-flight status snapshot after a newer Main workspace mutation starts', async () => {
    const workspace = { id: 'workspace-before-mutation', name: 'Workspace before mutation', path: 'D:\\workspace\\before-mutation', branch: 'main' }
    const status = deferred<Record<string, unknown>>()
    const getWorkspaceStatus = vi.fn(() => status.promise)
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces: vi.fn(async () => [workspace]),
      getPlanProjectPath: vi.fn(async () => workspace.path),
      getWorkspaceStatus,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    connection.connect()
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(1_800)
    await vi.waitFor(() => expect(getWorkspaceStatus).toHaveBeenCalledOnce())
    await runSerializedMainWorkspaceMutation(async () => undefined)
    status.resolve({ branch: 'stale', isGitRepo: true })
    await flushMicrotasks()

    expect(messages.filter((message) => message.type === 'workspace_list')).toHaveLength(1)
    connection.disconnect()
  })

  it('bounds Git status fan-out and stops queued status reads after disconnect', async () => {
    const workspaces = Array.from({ length: 300 }, (_, index) => ({
      id: `workspace-${index}`,
      name: `Workspace ${index}`,
      path: `D:\\workspace\\${index}`,
      branch: 'main',
    }))
    let activeRequests = 0
    let peakRequests = 0
    const getWorkspaceStatus = vi.fn(async () => {
      activeRequests += 1
      peakRequests = Math.max(peakRequests, activeRequests)
      await Promise.resolve()
      activeRequests -= 1
      return { branch: 'main', isGitRepo: true }
    })
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces: vi.fn(async () => workspaces),
      getPlanProjectPath: vi.fn(async () => workspaces[0]?.path ?? null),
      getWorkspaceStatus,
    })

    const boundedConnection = new IpcConnection()
    boundedConnection.connect()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_800)
    await vi.waitFor(() => expect(getWorkspaceStatus).toHaveBeenCalledTimes(300))
    expect(peakRequests).toBeLessThanOrEqual(4)
    boundedConnection.disconnect()

    const status = deferred<Record<string, unknown>>()
    const queuedStatus = vi.fn(() => status.promise)
    setWorkbenchWindow({
      onChatResponse: vi.fn(() => () => {}),
      onConfigAck: vi.fn(() => () => {}),
      loadConfig: vi.fn(async () => ({})),
      loadWorkspaces: vi.fn(async () => workspaces.slice(0, 40)),
      getPlanProjectPath: vi.fn(async () => workspaces[0]?.path ?? null),
      getWorkspaceStatus: queuedStatus,
    })

    const disconnecting = new IpcConnection()
    disconnecting.connect()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_800)
    await vi.waitFor(() => expect(queuedStatus).toHaveBeenCalledTimes(4))
    disconnecting.disconnect()
    status.resolve({ branch: 'main', isGitRepo: true })
    await flushMicrotasks()
    expect(queuedStatus).toHaveBeenCalledTimes(4)
  })
})

describe('IPC Plan response ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    restoreWindow()
  })

  function owner(sessionId: string, projectPath: string, generation: number): PlanOperationOwner {
    return {
      sessionId,
      projectPath,
      operationId: `plan-list-${generation}`,
      generation,
      kind: 'list',
    }
  }

  function focus(planId: string, sessionId: string, projectPath: string): PlanUpdatePayload {
    return {
      steps: [{ id: `${planId}-step`, index: 0, title: planId, status: 'pending' }],
      metadata: {
        id: planId,
        title: planId,
        createdAt: new Date(1).toISOString(),
        updatedAt: new Date(2).toISOString(),
        scope: 'session',
        status: 'active',
        source: 'user_created',
        sessionId,
        projectPath,
      },
    }
  }

  it('echoes each request owner when cross-session list responses finish out of order', async () => {
    const responseA = deferred<{ plans: unknown[]; focus: PlanUpdatePayload }>()
    const responseB = deferred<{ plans: unknown[]; focus: PlanUpdatePayload }>()
    const planList = vi.fn((request: { sessionId?: string }) => (
      request.sessionId === 'session-a' ? responseA.promise : responseB.promise
    ))
    setWorkbenchWindow({ planList })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)
    const ownerA = owner('session-a', 'D:\\projects\\a', 1)
    const ownerB = owner('session-b', 'D:\\projects\\b', 2)

    expect(connection.send({
      type: 'plan_list_request',
      sessionId: ownerA.sessionId ?? undefined,
      projectPath: ownerA.projectPath,
      operationOwner: ownerA,
    })).toBeUndefined()
    connection.send({
      type: 'plan_list_request',
      sessionId: ownerB.sessionId ?? undefined,
      projectPath: ownerB.projectPath,
      operationOwner: ownerB,
    })

    responseB.resolve({
      plans: [{ id: 'plan-b' }],
      focus: focus('plan-b', ownerB.sessionId!, ownerB.projectPath!),
    })
    await flushMicrotasks()
    responseA.resolve({
      plans: [{ id: 'plan-a' }],
      focus: focus('plan-a', ownerA.sessionId!, ownerA.projectPath!),
    })
    await flushMicrotasks()

    expect(planList).toHaveBeenCalledTimes(2)
    expect(planList.mock.calls[0]?.[0]).not.toHaveProperty('operationOwner')
    expect(planList.mock.calls[1]?.[0]).not.toHaveProperty('operationOwner')
    expect(messages.filter((message) => message.type === 'plan_list').map((message) => message.operationOwner))
      .toEqual([ownerB, ownerA])
    expect(messages.filter((message) => message.type === 'plan_update').map((message) => message.operationOwner))
      .toEqual([ownerB, ownerA])
  })

  it('uses the locale loaded during plan dispatch for the completion message', async () => {
    const localePreference = deferred<'zh-CN'>()
    const planCreate = vi.fn().mockResolvedValue({
      planId: 'plan-a',
      update: { steps: [] },
      list: { plans: [] },
    })
    setWorkbenchWindow({
      getLocalePreference: vi.fn(() => localePreference.promise),
      planCreate,
    })

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)

    connection.send({ type: 'plan_create', title: 'Plan A', steps: [] })
    expect(planCreate).not.toHaveBeenCalled()

    localePreference.resolve('zh-CN')
    await flushMicrotasks()

    expect(planCreate).toHaveBeenCalledOnce()
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'plan_manage_result',
      planId: 'plan-a',
      action: 'create',
      success: true,
      message: translate('zh-CN', 'ipc.planCreated'),
    }))
  })

  it('reports every missing required Plan method instead of faking success or an empty list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    setWorkbenchWindow({})

    const connection = new IpcConnection()
    const messages: Array<Record<string, unknown>> = []
    connection.onMessage = (message) => messages.push(message as unknown as Record<string, unknown>)

    connection.send({ type: 'plan_create', title: 'Plan A', steps: [] })
    connection.send({ type: 'plan_list_request', planId: 'plan-a' })
    connection.send({ type: 'plan_manage', planId: 'plan-a', action: 'pause' })
    connection.send({
      type: 'plan_step_edit',
      planId: 'plan-a',
      stepId: 'step-a',
      field: 'title',
      newValue: 'Updated',
    })
    connection.send({
      type: 'plan_step_move',
      planId: 'plan-a',
      stepId: 'step-a',
      newIndex: 0,
    })
    connection.send({ type: 'plan_approval_response', planId: 'plan-a', approved: true })
    await flushMicrotasks()

    const failures = messages.filter((message) => (
      message.type === 'plan_manage_result' && message.success === false
    ))
    expect(failures.map((message) => message.action)).toEqual(expect.arrayContaining([
      'create',
      'list',
      'pause',
      'title',
      'reorder',
      'approval',
    ]))
    expect(failures).toHaveLength(6)
    expect(failures).toContainEqual(expect.objectContaining({
      action: 'list',
      planId: 'plan-a',
      message: expect.stringContaining('planList'),
    }))
    expect(messages.some((message) => message.type === 'plan_list')).toBe(false)
    expect(messages.some((message) => message.success === true)).toBe(false)
  })
})
