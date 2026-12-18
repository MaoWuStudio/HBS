// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, beforeEach, vi } from 'vitest'

import type {
  HarnessCore,
  HarnessEvent,
  HarnessSessionSnapshot,
  HarnessTool,
  HarnessToolExecutionContext,
  HarnessToolResolverContext,
} from '@hongbaoshu/harness-core'
import type { HbsBuiltInPermissionProfileId } from '@shared/permissions/permissionProfiles'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { McpResourceMethod } from '@shared/tools/mcpResourceTools'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import {
  getMainSessionRuntimeAuthorityGeneration,
} from '../../../persistence/session-runtime-authority-lifecycle'
import {
  installDirectApiHostToolRuntimePort,
} from '../../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import {
  resolveMainHbsWorkspaceBinding,
} from '../../../tools/permissions/main-workspace-binding'
import {
  createHbsTurnPermissionState,
} from '../../../tools/permissions/test-support/create-turn-permission-state'
import {
  resetRuntimeCommandUnifiedExecSessionsForTests,
} from '../../../tools/runtime-command/runtime-command-unified-exec-session'
import {
  clearRuntimeWebFetchSnapshotsForSession,
} from '../../../tools/web-fetch/runtime-web-fetch-snapshots'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../../workspace/files/workspace-filesystem-authority-composition'
import {
  installWorkspaceFilesystemAuthorityPort,
  type WorkspaceFilesystemAuthorityPort,
} from '../../../workspace/files/workspace-filesystem-authority-port'
import type { HostMcpServerToolBinding } from '../../mcp/mcp-host-asset-registry'
import {
  createDirectApiHostToolRuntimeHost,
} from '../../runtime-control/direct-api-host-tool-runtime-host'
import {
  createMainHostDurableExecutionObserver,
} from '../../runtime-control/main-host-durable-execution-observer'
import {
  createRuntimeDurableExecutionStore,
} from '../../runtime-control/runtime-durable-execution-store'
import {
  bindDiscoveredHbsMcpCapability,
  projectDiscoveredHbsMcpCapability,
} from '../hbs-harness-mcp-tools'
import {
  createHbsHarnessWorkspaceRuntimeToolBinding,
  type HbsHarnessWorkspaceRuntimeToolName,
} from '../hbs-harness-workspace-runtime-tools'

export const CORE_TURN_ID = 'core-turn-workspace-runtime-tools'
export const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export type WorkspaceRuntimeToolBindingInput = Parameters<
  typeof createHbsHarnessWorkspaceRuntimeToolBinding
>[0]
export type CommandApprovalInput = Parameters<
  NonNullable<WorkspaceRuntimeToolBindingInput['requestCommandApproval']>
>[0]
export type RuntimeExecutionRecordInput = Parameters<
  NonNullable<WorkspaceRuntimeToolBindingInput['recordRuntimeCapabilityExecution']>
>[0]

export type WorkspaceRuntimeBindingOptions = Readonly<{
  apiProvider?: string
  profileId?: HbsBuiltInPermissionProfileId
  dispatchSignal?: AbortSignal
  providerMediaReadRoute?: 'google' | 'openai'
  providerMediaReadDisabled?: boolean
  providerMultimodalFileSupport?: boolean
  resolveDurableExecutionObserver?: WorkspaceRuntimeToolBindingInput['resolveDurableExecutionObserver']
  requestCommandApproval?: WorkspaceRuntimeToolBindingInput['requestCommandApproval']
  clarificationRequestHandler?: WorkspaceRuntimeToolBindingInput['clarificationRequestHandler']
  updateRuntimeTodos?: WorkspaceRuntimeToolBindingInput['updateRuntimeTodos']
  recordRuntimeCapabilityExecution?: WorkspaceRuntimeToolBindingInput['recordRuntimeCapabilityExecution']
  providerImageMediaTypes?: WorkspaceRuntimeToolBindingInput['providerImageMediaTypes']
}>

export type McpBindingOptions = Readonly<{
  providerImageMediaTypes?: WorkspaceRuntimeToolBindingInput['providerImageMediaTypes']
  inputSchema?: RuntimeCapabilityEntry['inputSchema']
  resourceMethod?: McpResourceMethod
}>

interface WorkspaceEntry {
  id: string
  name: string
  path: string
  branch: string
  sessionId: string
}

export class WorkspaceRuntimeToolsHarness {
  private fixtureSequence = 0
  private readonly createdRoots: string[] = []
  private readonly issuedContexts: ToolExecutionContext[] = []
  private readonly openedDatabases: Database.Database[] = []
  private workspaceEntries: WorkspaceEntry[] = []
  private releaseFilesystemAuthority: (() => void) | undefined
  private _installedFilesystemAuthority: WorkspaceFilesystemAuthorityPort | undefined
  private _sessionId = ''
  private _workspaceId = ''
  private _workspaceRoot = ''
  private _authorityPathResolutionCount = 0
  private _authorityWriteCount = 0
  private _afterAuthorityWrite: (() => void) | undefined

  get sessionId(): string {
    return this._sessionId
  }

  get workspaceId(): string {
    return this._workspaceId
  }

  get workspaceRoot(): string {
    return this._workspaceRoot
  }

  get installedFilesystemAuthority(): WorkspaceFilesystemAuthorityPort | undefined {
    return this._installedFilesystemAuthority
  }

  get authorityPathResolutionCount(): number {
    return this._authorityPathResolutionCount
  }

  get authorityWriteCount(): number {
    return this._authorityWriteCount
  }

  set afterAuthorityWrite(callback: (() => void) | undefined) {
    this._afterAuthorityWrite = callback
  }

  createWorkspace(): string {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'hbs-core-read-tools-'))
    this.createdRoots.push(root)
    fs.mkdirSync(path.join(root, '.git'))
    return fs.realpathSync.native(root)
  }

  workspaceBinding() {
    const resolution = resolveMainHbsWorkspaceBinding({
      sessionId: this._sessionId,
      selectors: [this._workspaceRoot],
      platform: process.platform,
      registeredWorkspaces: [{
        id: this._workspaceId,
        path: this._workspaceRoot,
        sessionId: this._sessionId,
      }],
    })
    if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
    return resolution.binding
  }

  permissionState(profileId: HbsBuiltInPermissionProfileId = ':read-only') {
    const resolution = createHbsTurnPermissionState({
      sessionId: this._sessionId,
      turnId: `permission-${CORE_TURN_ID}`,
      workspaceBinding: this.workspaceBinding(),
      selection: {
        schemaVersion: 1,
        sessionId: this._sessionId,
        profileId,
        revision: 1,
        source: 'session-metadata',
      },
      platform: process.platform,
      sourceEnvironment: {},
    })
    if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
    return resolution.state
  }

  executionContext(
    accessMode: 'read-only' | 'workspace-write' = 'read-only',
  ): ToolExecutionContext {
    const context = issueMainOwnedWorkspaceContext(
      { loadWorkspaces: () => this.workspaceEntries },
      {
        workspaceId: this._workspaceId,
        folderPath: this._workspaceRoot,
        accessMode,
        sessionId: this._sessionId,
        actor: 'main-agent',
        persistence: 'runtime',
      },
    )
    this.issuedContexts.push(context)
    return context
  }

  sessionSnapshot(): HarnessSessionSnapshot {
    return Object.freeze({
      schemaVersion: 1 as const,
      id: this._sessionId,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      messages: Object.freeze([]),
      turns: Object.freeze([Object.freeze({
        id: CORE_TURN_ID,
        status: 'running' as const,
        startedAt: 1,
        inputMessageId: 'user-read-tools',
        outputMessageIds: Object.freeze([]),
        runtimeId: 'runtime-read-tools',
      })]),
      contextCheckpoints: Object.freeze([]),
    })
  }

  resolverContext(): HarnessToolResolverContext {
    return {
      sessionId: this._sessionId,
      turnId: CORE_TURN_ID,
      session: this.sessionSnapshot(),
      signal: new AbortController().signal,
    }
  }

  toolExecutionContext(
    argumentsValue: HarnessToolExecutionContext['arguments'],
    input: Readonly<{
      modelTurn?: number
      callId?: string
      signal?: AbortSignal
      async?: boolean
    }> = {},
  ): HarnessToolExecutionContext {
    return {
      sessionId: this._sessionId,
      turnId: CORE_TURN_ID,
      modelTurn: input.modelTurn ?? 1,
      callId: input.callId ?? 'call-read-tools',
      ...(input.async === undefined ? {} : { async: input.async }),
      arguments: argumentsValue,
      signal: input.signal ?? new AbortController().signal,
    }
  }

  baseBindingInput(
    profileId: HbsBuiltInPermissionProfileId = ':read-only',
    accessMode: 'read-only' | 'workspace-write' = 'read-only',
  ) {
    return {
      sessionId: this._sessionId,
      turnId: CORE_TURN_ID,
      runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(this._sessionId),
      permissionState: this.permissionState(profileId),
      executionContext: this.executionContext(accessMode),
      workspacePath: this._workspaceRoot,
    } as const
  }

  createBinding(
    names: readonly HbsHarnessWorkspaceRuntimeToolName[],
    capabilities = names.map((name) => createBuiltinCapability(name)),
    options: WorkspaceRuntimeBindingOptions = {},
  ) {
    const workspaceWrite = names.some((name) => (
      name === 'file_write' || name === 'file_edit' || name === 'run_command'
    ))
    return {
      binding: createHbsHarnessWorkspaceRuntimeToolBinding({
        ...this.baseBindingInput(
          options.profileId ?? (workspaceWrite ? ':workspace' : ':read-only'),
          workspaceWrite ? 'workspace-write' : 'read-only',
        ),
        capabilityEntries: capabilities,
        ...(options.apiProvider && { apiProvider: options.apiProvider }),
        executableToolNames: names,
        providerMediaReadRoute: options.providerMediaReadRoute,
        providerMediaReadDisabled: options.providerMediaReadDisabled,
        providerMultimodalFileSupport: options.providerMultimodalFileSupport
          ?? (options.providerMediaReadRoute === 'google'),
        ...(options.providerImageMediaTypes
          ? { providerImageMediaTypes: options.providerImageMediaTypes }
          : names.includes('view_image')
            ? { providerImageMediaTypes: ['image/png'] as const }
            : {}),
        ...(options.dispatchSignal ? { dispatchSignal: options.dispatchSignal } : {}),
        ...(options.resolveDurableExecutionObserver
          ? { resolveDurableExecutionObserver: options.resolveDurableExecutionObserver }
          : {}),
        ...(options.requestCommandApproval
          ? { requestCommandApproval: options.requestCommandApproval }
          : names.includes('run_command')
            ? {
                requestCommandApproval: async () => ({
                  status: 'denied' as const,
                  reasonCode: 'test_command_denied',
                  message: 'Command approval denied by the test Host.',
                }),
              }
            : {}),
        ...(options.clarificationRequestHandler
          ? { clarificationRequestHandler: options.clarificationRequestHandler }
          : {}),
        ...(options.updateRuntimeTodos
          ? { updateRuntimeTodos: options.updateRuntimeTodos }
          : {}),
        recordRuntimeCapabilityExecution: options.recordRuntimeCapabilityExecution
          ?? (() => ({ append: { state: 'accepted' as const } })),
      }),
      capabilities,
    }
  }

  createMcpBinding(options: McpBindingOptions = {}) {
    const inputSchema: RuntimeCapabilityEntry['inputSchema'] = options.inputSchema ?? {
      type: 'object',
      properties: {},
      additionalProperties: false,
    }
    const server: HostMcpServerToolBinding = {
      asset: {
        id: 'approval-fixture',
        kind: 'mcp-server',
        schemaVersion: 1,
        version: '1',
        name: 'Fixture',
        source: 'local',
        scope: 'workspace',
        enabled: true,
        transport: 'http',
        url: 'https://example.invalid/mcp',
      },
      scope: 'workspace',
      manifestPath: path.join(this._workspaceRoot, 'mcp.json'),
      contentHash: 'fixture',
      workspacePath: this._workspaceRoot,
      processDefinitionDigest: 'fixture',
      ...(options.resourceMethod ? { resourceMethod: options.resourceMethod } : {}),
    }
    const discovered: RuntimeCapabilityEntry = {
      id: 'mcp:approval-fixture:observe',
      name: 'observe',
      kind: 'mcp.tool',
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'local',
      workspaceScoped: true,
      labels: ['mcp'],
      sourceRef: {
        kind: 'mcp-server',
        id: server.asset.id,
        name: 'Fixture',
        scope: 'workspace',
        manifestPath: server.manifestPath,
      },
      inputSchema,
      audit: {
        inspectable: true,
        executable: true,
        state: 'ready',
        reason: 'ready',
        warnings: [],
      },
    }
    if (options.resourceMethod) {
      discovered.name = options.resourceMethod
      discovered.id += ':protocol-resource'
    }
    const capability = projectDiscoveredHbsMcpCapability(
      bindDiscoveredHbsMcpCapability(discovered, server),
    )
    return {
      name: capability.name,
      binding: createHbsHarnessWorkspaceRuntimeToolBinding({
        ...this.baseBindingInput(),
        capabilityEntries: [capability],
        executableToolNames: [capability.name],
        recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' as const } }),
        ...(options.providerImageMediaTypes
          ? { providerImageMediaTypes: options.providerImageMediaTypes }
          : {}),
      }),
    }
  }

  createDurableObserver() {
    const database = new Database(':memory:')
    this.openedDatabases.push(database)
    const store = createRuntimeDurableExecutionStore(database)
    store.ensureSchema()
    const observer = createMainHostDurableExecutionObserver({ store })
    return { database, store, observer }
  }

  async resolveTool(
    binding: ReturnType<typeof createHbsHarnessWorkspaceRuntimeToolBinding>,
    name: string,
  ): Promise<Readonly<HarnessTool>> {
    const tools = await binding.resolveTools(this.resolverContext())
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`Expected ${name} tool`)
    return tool
  }

  async runCoreTurn(
    core: HarnessCore,
    text: string,
    options: Readonly<{ turnId?: string; signal?: AbortSignal }> = {},
  ): Promise<{ events: HarnessEvent[]; terminal: HarnessEvent['type'] | '' }> {
    const events: HarnessEvent[] = []
    let terminal: HarnessEvent['type'] | '' = ''
    for await (const event of core.runTurn({
      sessionId: this._sessionId,
      ...(options.turnId === undefined ? { turnId: CORE_TURN_ID } : { turnId: options.turnId }),
      ...(options.signal ? { signal: options.signal } : {}),
      message: [{ type: 'text', text }],
    })) {
      events.push(event)
      terminal = event.type
    }
    return { events, terminal }
  }

  reset(): void {
    this.fixtureSequence += 1
    this._sessionId = `session-hbs-core-read-tools-${this.fixtureSequence}`
    this._workspaceId = `workspace-hbs-core-read-tools-${this.fixtureSequence}`
    this._workspaceRoot = this.createWorkspace()
    this.workspaceEntries = [{
      id: this._workspaceId,
      name: this._workspaceId,
      path: this._workspaceRoot,
      branch: '',
      sessionId: this._sessionId,
    }]
    this._authorityPathResolutionCount = 0
    this._authorityWriteCount = 0
    this._afterAuthorityWrite = undefined
    const baseAuthority = createMainOwnedWorkspaceFilesystemAuthorityPort({
      loadWorkspaces: () => this.workspaceEntries,
    })
    const authority: WorkspaceFilesystemAuthorityPort = {
      ...baseAuthority,
      resolvePathWithinToolExecutionContext: (context, requestedPath, mode) => {
        this._authorityPathResolutionCount += 1
        return baseAuthority.resolvePathWithinToolExecutionContext(context, requestedPath, mode)
      },
      writeHostAuthorizedFileAsync: async (input) => {
        this._authorityWriteCount += 1
        const result = await baseAuthority.writeHostAuthorizedFileAsync(input)
        this._afterAuthorityWrite?.()
        return result
      },
    }
    this._installedFilesystemAuthority = authority
    this.releaseFilesystemAuthority = installWorkspaceFilesystemAuthorityPort(authority)
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
  }

  dispose(): void {
    clearRuntimeWebFetchSnapshotsForSession(this._sessionId)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetRuntimeCommandUnifiedExecSessionsForTests()
    for (const database of this.openedDatabases.splice(0)) {
      if (database.open) database.close()
    }
    for (const context of this.issuedContexts.splice(0)) {
      this._installedFilesystemAuthority?.releaseContext(context)
    }
    this.releaseFilesystemAuthority?.()
    this.releaseFilesystemAuthority = undefined
    this._installedFilesystemAuthority = undefined
    for (const root of this.createdRoots.splice(0)) {
      const relative = path.relative(path.resolve('.tmp/test-artifacts'), path.resolve(root))
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('test artifact path mismatch')
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
    vi.clearAllMocks()
  }
}

export function createMcpCallResponse(
  overrides: Readonly<Record<string, unknown>> & Readonly<{ content?: unknown[] }> = {},
) {
  const content = overrides.content ?? [{ type: 'text', text: 'Observed.' }]
  return {
    serverId: 'approval-fixture',
    toolName: 'observe',
    ok: true,
    status: 'completed',
    startedAt: new Date().toISOString(),
    durationMs: 1,
    result: { content },
    content,
    isError: false,
    errors: [],
    ...overrides,
  }
}

export function createWebFetchReply(
  body: string,
  overrides: Readonly<{
    status?: number
    ok?: boolean
    contentType?: string
    headers?: Headers
    truncated?: boolean
  }> = {},
) {
  const status = overrides.status ?? 200
  return {
    status,
    ok: overrides.ok ?? status < 400,
    headers: overrides.headers ?? new Headers({ 'content-type': overrides.contentType ?? 'text/plain' }),
    bodyBytes: Buffer.from(body),
    text: body,
    bytes: Buffer.byteLength(body),
    truncated: overrides.truncated ?? false,
  }
}

export function useWorkspaceRuntimeToolsHarness(
  hooks?: Readonly<{
    beforeEach?: (harness: WorkspaceRuntimeToolsHarness) => void
    afterEach?: (harness: WorkspaceRuntimeToolsHarness) => void | Promise<void>
  }>,
): WorkspaceRuntimeToolsHarness {
  const harness = new WorkspaceRuntimeToolsHarness()
  beforeEach(() => {
    harness.reset()
    hooks?.beforeEach?.(harness)
  })
  afterEach(async () => {
    try {
      await hooks?.afterEach?.(harness)
    } finally {
      harness.dispose()
    }
  })
  return harness
}
