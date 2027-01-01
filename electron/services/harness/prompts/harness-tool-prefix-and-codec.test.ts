// SPDX-License-Identifier: MPL-2.0
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createHarnessCore, type HarnessModelMessage, type HarnessModelRequest, type HarnessToolDefinition } from '@hongbaoshu/harness-core'
import type { ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import { HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY } from '@shared/permissions/permissionProfiles'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import {
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
} from '@shared/runtime/context/runtimePromptImage'
import { normalizeRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../../config/config-store'

const fixture = vi.hoisted(() => ({ storageRoot: '', config: { activeMode: 'api', providers: {} } as AppConfig }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => fixture.storageRoot }))
vi.mock('../../config/config-store', async importOriginal => ({
  ...await importOriginal<object>(), loadConfig: () => fixture.config,
}))

import { retainPromptReadback, readRetainedPromptReadback } from './prompt-readback'
import { buildChatDispatchSystemPromptEnvelope } from './chat-dispatch-system-prompt-inventory'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { getAssetDirectory } from '../../assets/file-asset-store'
import * as database from '../../persistence/database/app-database'
import { closeDatabase, createSession, getDb, getSessionMetadata, patchMainSessionMetadataFields, updateSessionMeta } from '../../persistence/database/app-database'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import * as mcpBindings from '../mcp/mcp-host-asset-registry'
import * as mcpLifecycle from '../../tools/mcp/mcp-server-lifecycle'
import * as assetScanner from '../../workspace/assets/asset-scanner'
import * as mcpTools from '../tool-bindings/mcp-tools'
import { snapshotHbsToolPrefixDisclosure, readHbsHarnessCoreToolPrefixCapture, createHbsHarnessCoreToolPrefixRecorder, recordHbsHarnessCoreToolPrefix, readHbsHarnessCoreToolPrefix, readForkDeclarationPrefix } from './harness-tool-prefix'
import { createRequestPrefixAssemblyReader } from './harness-request-prefix'
import { shouldDeclareSkillsListDirectly } from './agent-runtime-prompt'
import {
  isHbsChatMessageImageProjectionSupported,
  preflightHbsChatMessageImageProjection,
  preflightHbsHarnessContentImageProjection,
  projectHarnessModelMessageToHbsChatMessage,
  projectHbsChatMessageToHarnessContent,
} from '../model-adapters/harness-message-codec'

const metadataKey = 'hbsHarnessCoreToolPrefixV1'
const artifactRoot = path.resolve('.tmp/test-artifacts/hbs-harness-core-tool-prefix')
const sessionId = 'persisted-tool-prefix'
const routeIdentity: ContextWindowCapabilityIdentity = {
  provider: 'openai', backendType: 'native_agent', productRoute: 'openai',
  endpointFingerprint: 'ep_0123456789abcdef', model: 'gpt-5.6', modelVersion: 'gpt-5.6',
}
const definitions: readonly HarnessToolDefinition[] = [
  { name: 'read', description: 'Read the fixture record.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'wait_for_tools', inputSchema: { type: 'object', properties: {} }, async: true },
  { name: 'send_user_message', inputSchema: { type: 'object', properties: {} } },
  { name: 'run_tool_script', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
  { name: 'read_tool_result', inputSchema: { type: 'object', properties: { resultRef: { type: 'string' } } } },
]

function profile(id: string): AgentProfile {
  return { id, name: id, role: 'Assistant', kind: 'coordinator', active: true, channel: 'api_openai', model: 'gpt-5.6',
    backendType: 'native_agent', apiProvider: 'openai', systemPrompt: 'Stable instructions.', tools: { file_read: true }, headlessBrowserEnabled: false }
}

function metadata() { return getSessionMetadata(sessionId)! }
function read(overrides: Partial<Parameters<typeof readHbsHarnessCoreToolPrefix>[0]> = {}) {
  return readHbsHarnessCoreToolPrefix({ sessionId, routeIdentity, metadata: metadata(), appConfig: fixture.config, ...overrides })
}
function savedRecord(): Record<string, unknown> {
  const value = metadata()[metadataKey]
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a recorded tool prefix.')
  return value as Record<string, unknown>
}

function installSelectedToolPreset() {
  const profileRoot = path.join(fixture.storageRoot, 'profile-assets')
  const presetDirectory = path.join(profileRoot, 'tool-presets')
  fs.mkdirSync(presetDirectory, { recursive: true })
  const presetPath = path.join(presetDirectory, 'selected.json')
  const preset = { id: 'selected-preset', kind: 'tool-preset', schemaVersion: 1, version: '1.0.0',
    name: 'Selected fixture tools', source: 'local', scope: 'global', enabled: true, readOnly: true }
  const write = (toolNames: string[], updatedAt?: string) => fs.writeFileSync(presetPath, JSON.stringify({ ...preset, toolNames, ...(updatedAt ? { updatedAt } : {}) }))
  write(['file_read'])
  fixture.config.localSpace = { profileAssetRoot: profileRoot }
  fixture.config.workspaces = []
  patchMainSessionMetadataFields(sessionId, { remove: ['preferredWorkspaceId'] })
  fixture.config.agentProfiles![0]!.toolPresetRefs = [{ kind: 'tool-preset', id: preset.id }]
  return write
}

async function currentDisclosure(phase?: 'planning' | 'review', assets?: McpServerAsset[], live = false) {
  const meta = metadata()
  const assembly = await createRequestPrefixAssemblyReader(sessionId, meta)()
  return snapshotHbsToolPrefixDisclosure(meta, fixture.config, phase, shouldDeclareSkillsListDirectly(assembly),
    assets ?? assembly?.mcpServerAssets, assembly, live)
}

async function sampleAndRecord(sampledDefinitions: readonly HarnessToolDefinition[] = definitions, capabilityEntries?: readonly RuntimeCapabilityEntry[],
  disclosure?: ReturnType<typeof snapshotHbsToolPrefixDisclosure>): Promise<HarnessModelRequest> {
  let sampled: HarnessModelRequest | undefined
  const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
  const core = createHarnessCore({
    storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
    tools: sampledDefinitions.map(tool => ({ ...tool, execute,
      ...(tool.name === 'access_mcp_service' ? { schemaValidation: 'host' as const,
        validate: () => { throw new Error('Prefix sampling must not invoke the MCP service.') } } : {}),
    })),
    model: { async *stream(request) {
      sampled = request
      await recordHbsHarnessCoreToolPrefix({ request, routeIdentity, capabilityEntries, disclosure })
      yield { type: 'text_delta', delta: 'Recorded.' }
      yield { type: 'done', finishReason: 'stop' }
    } },
  })
  for await (const event of core.runTurn({ sessionId, modelId: 'gpt-5.6', message: [{ type: 'text', text: 'Continue.' }],
    ...(disclosure?.phase ? { assistantMetadata: { orchestratorPhase: disclosure.phase } } : {}),
    systemPrompt: 'Stable instructions.', context: [{ content: [{ type: 'text', text: 'Transient notification.' }] }],
    reasoning: { enabled: true, effort: 'high' }, automaticTokenCompaction: false,
  })) expect(event.type, event.type === 'turn_failed' ? event.message : undefined).not.toBe('turn_failed')
  expect(execute).not.toHaveBeenCalled()
  if (!sampled) throw new Error('Expected a real Core sampling checkpoint.')
  expect(await read()).toEqual(sampledDefinitions)
  return sampled
}

function installMcpDeclaration() {
  const declaration = { name: 'remote_read', description: 'Read an MCP fixture record.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  }
  const definition: HarnessToolDefinition = { name: `mcp_${'a'.repeat(32)}`,
    description: `[Fixture MCP] ${declaration.name}: ${declaration.description}`, inputSchema: declaration.inputSchema,
  }
  const capability: RuntimeCapabilityEntry = { id: 'mcp:workspace:fixture-mcp:remote_read', kind: 'mcp.tool',
    name: definition.name, description: declaration.description,
    sourceRef: { kind: 'mcp-server', id: 'fixture-mcp', name: 'Fixture MCP', scope: 'workspace' },
    enabled: true, mounted: true, risk: 'low', trust: 'local', workspaceScoped: true, labels: ['mcp'],
    inputSchema: declaration.inputSchema,
    audit: { inspectable: true, executable: true, state: 'ready', reason: 'Fixture discovery.', warnings: [] },
  }
  const binding: ReturnType<typeof mcpBindings.resolveHostMcpServerToolBinding> = {
    asset: { id: 'fixture-mcp', kind: 'mcp-server', schemaVersion: 1, version: '1.0.0', name: 'Fixture MCP',
      source: 'local', scope: 'workspace', enabled: true, transport: 'http', url: 'https://fixture.example/mcp' },
    scope: 'workspace', workspacePath: fixture.storageRoot, manifestPath: path.join(fixture.storageRoot, 'mcp.json'),
    contentHash: 'fixture-manifest-hash', processDefinitionDigest: 'runtime-execution-instance-a',
  }
  const source = { manifestPath: binding.manifestPath, contentHash: binding.contentHash,
    configurationDigest: `sha256:${'1'.repeat(64)}`,
  }
  const runtime: ReturnType<typeof mcpLifecycle.listMcpServerRuntimes>[number] = {
    serverId: 'fixture-mcp', runtimeInstanceId: 'instance-a', status: 'running', ok: true, restartCount: 0,
    discoveredTools: [declaration], discoveredResources: [], discoveredPrompts: [], logs: [],
  }
  const resolveSource = vi.spyOn(mcpBindings, 'resolveHostMcpToolDeclarationSource').mockReturnValue(source)
  const resolveExecution = vi.spyOn(mcpBindings, 'resolveHostMcpServerToolBinding').mockReturnValue(binding)
  const snapshot = vi.spyOn(mcpTools, 'snapshotHbsMcpTools').mockImplementation(entries => entries.map(entry => ({
    binding, executionCapability: { ...entry, name: declaration.name },
    registration: { capabilityId: entry.id, definition },
  })))
  const runtimes = vi.spyOn(mcpLifecycle, 'listMcpServerRuntimes').mockReturnValue([runtime])
  const start = vi.spyOn(mcpLifecycle, 'startMcpServer').mockRejectedValue(new Error('Must not start a server'))
  const call = vi.spyOn(mcpLifecycle, 'callManagedMcpTool').mockRejectedValue(new Error('Must not execute a tool'))
  return { declaration, definition, binding, source, runtime, resolveSource, resolveExecution, snapshot, runtimes,
    start, call, tools: [...definitions, definition], capabilities: [capability],
  }
}

describe('durable non-executable Core tool prefix', () => {
  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    fixture.storageRoot = fs.mkdtempSync(path.join(artifactRoot, 'sqlite-'))
    fixture.config = {
      activeMode: 'api', providers: { openai: { apiKey: 'fixture-secret', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-5.6' } },
      agentProfiles: [profile('selected-agent'), profile('unselected-agent')],
      workspaces: [{ id: 'workspace-a', name: 'Fixture', path: fixture.storageRoot, branch: 'main' }],
      agentHooks: { schemaVersion: 1, hooks: [{ id: 'disabled-hook', name: 'Disabled fixture', event: 'turn-end', command: 'fixture-only', enabled: false, timeoutSeconds: 30 }] },
    }
    createSession({
      id: sessionId, title: 'Tool prefix fixture', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    patchMainSessionMetadataFields(sessionId, {
      set: {
        agentConfig: { id: 'selected-agent' }, preferredWorkspaceId: 'workspace-a', unrelatedUserNote: 'keep',
        [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { schemaVersion: 1, sessionId, profileId: ':read-only', modeId: 'request', revision: 1 },
      },
    })
    getCapabilityBroker().replaceActiveTools(sessionId, ['file_read'])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    getCapabilityBroker().clearSession(sessionId)
    await closeDatabase()
    const target = path.resolve(fixture.storageRoot)
    if (!target.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Refusing to clean outside test artifacts.')
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    fixture.storageRoot = ''
  })

  it('reopens the sampled prompt layout against the same session after restart', async () => {
    const sampled = await sampleAndRecord()
    const envelope = buildChatDispatchSystemPromptEnvelope({ 'narration-guidance': 'Stable instructions.', 'explicit-skill': 'Full tail body' })
    const readback = { route: { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5.6' },
      effectivePromptSegments: envelope.effectivePromptSegments }
    retainPromptReadback(sessionId, sampled.turnId, envelope.systemPrompt, readback)
    expect(JSON.stringify(metadata().effectivePromptReadbackV1)).not.toContain('Stable instructions.')
    await closeDatabase()
    expect(readRetainedPromptReadback(sessionId, metadata())).toEqual(readback)
    expect(readRetainedPromptReadback('unrelated', metadata())).toBeUndefined()
  })

  it('restores the accepted parent system blocks from SQLite only for the recorded turn, route, directory, and persona', async () => {
    const request = await sampleAndRecord()
    const source = { parentSessionId: sessionId, parentTurnId: request.turnId, routeIdentity, agentId: 'master', workspacePath: 'project' }
    const sampled = { routeIdentity, context: [], tools: request.tools, forkSource: { turnId: request.turnId, agentId: 'master',
      workspacePath: 'project', capabilityPolicyHash: 'captured', systemParts: { 'agent-preset': 'Stable instructions.' } } }
    expect(await readForkDeclarationPrefix(source, sampled)).toBeUndefined()
    expect(await readForkDeclarationPrefix({ ...source, capabilityPolicyHash: 'captured' }, sampled)).toBe(sampled)
    expect(await readForkDeclarationPrefix(source)).toBeUndefined()
    await recordHbsHarnessCoreToolPrefix({ routeIdentity, request, forkSource: { agentId: source.agentId, workspacePath: source.workspacePath,
      systemParts: { 'agent-preset': 'Stable instructions.', 'explicit-skill': 'private turn tail' } } })
    const stored = savedRecord()
    expect(JSON.stringify(stored.forkPrompt)).not.toContain('Stable instructions.')
    expect(JSON.stringify(stored.forkPrompt)).not.toContain('private turn tail')
    await closeDatabase()
    const recovered = await readForkDeclarationPrefix(source)
    expect(recovered?.tools).toEqual(definitions)
    expect(recovered?.reasoning).toEqual(request.reasoning)
    expect(recovered?.forkSource?.systemParts['agent-preset']).toBe('Stable instructions.')
    expect(recovered?.forkSource?.systemParts).not.toHaveProperty('explicit-skill')
    for (const change of [{ parentTurnId: 'other' }, { agentId: 'other' }, { roleId: 'reviewer' }, { workspacePath: 'other' }, { capabilityPolicyHash: 'changed' },
      { routeIdentity: { ...routeIdentity, model: 'other' } }]) {
      expect(await readForkDeclarationPrefix({ ...source, ...change })).toBeUndefined()
    }
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: { ...stored, forkPrompt: { ...(stored.forkPrompt as object), blockLengths: [] } } } })
    expect(await readForkDeclarationPrefix(source)).toBeUndefined()
  })
  it('recovers an inherited child declaration prefix and parent reasoning baseline after the parent advances to a later turn', async () => {
    const childSessionId = 'tool-prefix-child-session'
    createSession({ id: childSessionId, title: 'Fork child prefix fixture', createdAt: 2, updatedAt: 2,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    patchMainSessionMetadataFields(childSessionId, { set: {
      agentConfig: { id: 'selected-agent' }, preferredWorkspaceId: 'workspace-a',
      [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { schemaVersion: 1, sessionId: childSessionId, profileId: ':read-only', modeId: 'request', revision: 1 },
    } })
    getCapabilityBroker().replaceActiveTools(childSessionId, ['file_read'])
    try {
      const parentTurn1 = await sampleAndRecord()
      await recordHbsHarnessCoreToolPrefix({ routeIdentity, request: parentTurn1, forkSource: { agentId: 'master', workspacePath: 'project',
        systemParts: { 'agent-preset': 'Stable instructions.' } } })
      let childRequest: HarnessModelRequest | undefined
      const childCore = createHarnessCore({
        storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
        tools: definitions.map(tool => ({ ...tool, execute: vi.fn(() => ({ status: 'completed' as const, content: [] })) })),
        model: { async *stream(request) {
          childRequest = request
          yield { type: 'text_delta', delta: 'Child recorded.' }
          yield { type: 'done', finishReason: 'stop' }
        } },
      })
      for await (const event of childCore.runTurn({ sessionId: childSessionId, modelId: 'gpt-5.6', message: [{ type: 'text', text: 'Child turn 1.' }],
        systemPrompt: 'Stable instructions.',
        context: [{ id: 'agent-identity:task-1', metadata: { placement: 'fork_prefix', forkMessageIndex: 1, forkTaskId: 'task-1',
          parentReasoningBaseline: { enabled: true, effort: 'high' } }, content: [{ type: 'text', text: 'Delegated child.' }] }],
        reasoning: { enabled: true, effort: 'low' }, automaticTokenCompaction: false,
      })) expect(event.type, event.type === 'turn_failed' ? event.message : undefined).not.toBe('turn_failed')
      if (!childRequest) throw new Error('Expected child sampling checkpoint.')
      // Advance parent to turn 2 so parentTurn1 is no longer the parent's latest turn.
      await sampleAndRecord()
      const scope = { parentSessionId: sessionId, parentTurnId: parentTurn1.turnId, childSessionId, routeIdentity, agentId: 'master', workspacePath: 'project' }
      // Non-inherited child records must never masquerade as inherited fork declarations.
      await recordHbsHarnessCoreToolPrefix({ routeIdentity, request: childRequest, forkSource: { agentId: 'master', workspacePath: 'project',
        systemParts: { 'agent-preset': 'Stable instructions.' } } })
      expect(await readForkDeclarationPrefix(scope)).toBeUndefined()
      await recordHbsHarnessCoreToolPrefix({ routeIdentity, request: childRequest, forkSource: { inherited: true, agentId: 'master', workspacePath: 'project',
        systemParts: { 'agent-preset': 'Stable instructions.' } } })
      await closeDatabase()
      const recovered = await readForkDeclarationPrefix(scope)
      expect(recovered?.tools).toEqual(definitions)
      expect(recovered?.forkSource?.inherited).toBe(true)
      expect(recovered?.forkSource?.systemParts['agent-preset']).toBe('Stable instructions.')
      expect(recovered?.reasoning).toEqual({ enabled: true, effort: 'high' })
      for (const change of [{ agentId: 'other' }, { roleId: 'reviewer' }, { workspacePath: 'other' },
        { routeIdentity: { ...routeIdentity, model: 'other' } }]) {
        expect(await readForkDeclarationPrefix({ ...scope, ...change })).toBeUndefined()
      }
      patchMainSessionMetadataFields(childSessionId, { set: { generativeUiPolicy: 'off' } })
      expect(await readForkDeclarationPrefix(scope)).toBeUndefined()
    } finally {
      getCapabilityBroker().clearSession(childSessionId)
    }
  })
  it('invalidates and recovers the publish_ui policy at the selected persona and session scopes', async () => {
    const selected = fixture.config.agentProfiles![0]!
    selected.generativeUiPolicy = 'auto'
    await sampleAndRecord()
    selected.generativeUiPolicy = 'off'
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    patchMainSessionMetadataFields(sessionId, { set: { generativeUiPolicy: 'auto' } })
    expect(await read()).toEqual(definitions)
    selected.generativeUiPolicy = 'on_demand'
    expect(await read()).toEqual(definitions)
    patchMainSessionMetadataFields(sessionId, { remove: ['generativeUiPolicy'] })
    expect(await read()).toBeUndefined()
    selected.generativeUiPolicy = 'auto'
    expect(await read()).toEqual(definitions)
  })

  it.each([
    ['generate_image', 'imageGenerationExecution', (execution: string) => { fixture.config.imageGenerationSettings = { execution } }],
    ['transcribe_media', 'speechToTextExecution', (execution: string) => { fixture.config.voiceSettings = { speechToText: { execution } } }],
  ] as const)('checks session, persona and global gates for %s before the broker receives another turn', async (_tool, key, setGlobal) => {
    const selected = fixture.config.agentProfiles![0]!
    setGlobal('auto')
    await sampleAndRecord()
    const broker = getCapabilityBroker().snapshot(sessionId)
    const observe = vi.fn()
    setGlobal('openai')
    expect(await read()).toEqual(definitions)
    setGlobal('off')
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    selected[key] = 'auto'
    expect(await read()).toEqual(definitions)
    setGlobal('auto')
    selected[key] = 'off'
    expect(await read()).toBeUndefined()
    patchMainSessionMetadataFields(sessionId, { set: { [key]: 'auto' } })
    expect(await read()).toEqual(definitions)
    selected[key] = 'auto'
    patchMainSessionMetadataFields(sessionId, { set: { [key]: 'off' } })
    expect(await read()).toBeUndefined()
    patchMainSessionMetadataFields(sessionId, { remove: [key] })
    expect(await read()).toEqual(definitions)
    expect(getCapabilityBroker().snapshot(sessionId)).toEqual(broker)
  })

  it('keeps the sampled async surface version and reuses it after restoring the effective version', async () => {
    const disclosure = await currentDisclosure()
    const request = await sampleAndRecord(definitions, undefined, disclosure)
    patchMainSessionMetadataFields(sessionId, { set: { asyncToolSurfaceVersion: 'v2' }, remove: [metadataKey] })
    // The change can happen between binding the dispatch and recording its first model request.
    await recordHbsHarnessCoreToolPrefix({ request, routeIdentity, disclosure })
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    patchMainSessionMetadataFields(sessionId, { set: { asyncToolSurfaceVersion: 'v1' } })
    expect(await read()).toEqual(definitions)
    patchMainSessionMetadataFields(sessionId, { remove: ['asyncToolSurfaceVersion'] })
    expect(await read()).toEqual(definitions)
  })

  it('invalidates only the affected surface when a declaration moves into the catalog', async () => {
    await sampleAndRecord()
    fixture.config.capabilityRules = [{ kind: 'tool', id: 'file_read', surface: 'other', timing: 'lookup' }]
    expect(await read()).toEqual(definitions)
    fixture.config.capabilityRules = [{ kind: 'tool', id: 'file_read', surface: 'chat', timing: 'lookup' }]
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    fixture.config.capabilityRules = []
    expect(await read()).toEqual(definitions)
  })

  it('validates orchestrator settings and stage even when planning and review use the same route and declarations', async () => {
    const enabled = { version: 1, enabled: true }
    patchMainSessionMetadataFields(sessionId, { set: { orchestratorConfigV1: enabled } })
    const planning = [...definitions, { name: 'exit_plan_mode', inputSchema: { type: 'object', properties: {} } }]
    await sampleAndRecord(planning, undefined, await currentDisclosure('planning'))
    expect(await read({ orchestratorPhase: 'review' })).toBeUndefined()
    expect(await read({ orchestratorPhase: 'executing' })).toBeUndefined()
    await sampleAndRecord(planning, undefined, await currentDisclosure('review'))
    expect(await read({ orchestratorPhase: 'planning' })).toBeUndefined()
    expect(await read({ metadata: { ...metadata(), orchestratorConfigV1: { ...enabled, enabled: false } } })).toBeUndefined()
    fixture.config.orchestratorSettings = { version: 1, executorModel: { provider: 'openai', model: 'gpt-5.6', thinkingTier: 'high' } }
    expect(await read()).toBeUndefined()
  })

  it('invalidates a sampled prefix when adding a disk skill defers the catalog and accepts it again after removal', async () => {
    // Isolate the size threshold from the built-in skills that already require skills_list.
    fixture.config.capabilityRules = ['hbs-plugin-author', 'hbs-local-model-author'].map(id =>
      ({ kind: 'skill' as const, id, surface: 'chat', timing: 'start' as const }))
    const root = path.join(fixture.storageRoot, 'profile-assets')
    const skills = path.join(root, 'skills')
    fs.mkdirSync(skills, { recursive: true })
    fixture.config.localSpace = { profileAssetRoot: root }
    await sampleAndRecord()
    const filename = path.join(skills, 'catalog-boundary.md')
    fs.writeFileSync(filename, ['---', 'name: catalog-boundary', 'enabled: true', 'description: ' + 'skill '.repeat(15000), '---', 'Read me.'].join('\n'))
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    fs.unlinkSync(filename)
    expect(await read()).toEqual(definitions)
  })

  it('invalidates changed default persona names and roles when the request declares dispatch_agent_task', async () => {
    const withAgents = [...definitions, { name: 'dispatch_agent_task', inputSchema: { type: 'object', properties: {} } }]
    await sampleAndRecord(withAgents)
    const persona = fixture.config.agentProfiles![1]!
    const originalName = persona.name
    persona.name = 'Renamed default subagent'
    expect(await read()).toBeUndefined()
    persona.name = originalName
    expect(await read()).toEqual(withAgents)
    persona.role = 'A different specialist role'
    expect(await read()).toBeUndefined()
  })

  it('invalidates a selected tool preset when its file changes toolNames, without treating timestamps as tool changes', async () => {
    const write = installSelectedToolPreset()
    await sampleAndRecord()
    write(['file_read', 'web_fetch'])
    expect(await read()).toBeUndefined()
    write(['file_read'], '2026-10-22T00:00:00Z')
    expect(await read()).toEqual(definitions)
  })

  it('captures tool-loop configuration once and keeps its original fingerprint when settings change during sampling', async () => {
    const write = installSelectedToolPreset()
    let prepare = createHbsHarnessCoreToolPrefixRecorder({ routeIdentity })
    let samples = 0
    const recordedHashes: unknown[] = []
    const scan = vi.spyOn(assetScanner, 'scanSelectedToolPresets')
    try {
      const core = createHarnessCore({
        storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
        tools: definitions.map(tool => ({ ...tool, execute: () => ({ status: 'completed' as const, content: [] }) })),
        model: { async *stream(request) {
          const accepted = await prepare(request)
          samples += 1
          if (samples === 1) write(['file_read', 'web_fetch'])
          await accepted()
          recordedHashes.push(savedRecord().configurationHash)
          if (samples === 1) {
            yield { type: 'tool_call', call: { id: 'fixture-read', name: 'read', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Done.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } },
      })
      const run = async () => {
        for await (const event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue.' }], automaticTokenCompaction: false })) {
          expect(event.type).not.toBe('turn_failed')
        }
      }
      await run()
      expect(samples).toBe(2)
      expect(scan).toHaveBeenCalledOnce()
      expect(recordedHashes[1]).toBe(recordedHashes[0])
      expect(await read()).toBeUndefined()
      prepare = createHbsHarnessCoreToolPrefixRecorder({ routeIdentity })
      await run()
      expect(recordedHashes[2]).not.toBe(recordedHashes[0])
      expect(await read()).toEqual(definitions)
    } finally {
      scan.mockRestore()
    }
  })

  it('does not certify an existing binding with new settings when tool availability also changes', async () => {
    const write = installSelectedToolPreset()
    const prepare = createHbsHarnessCoreToolPrefixRecorder({ routeIdentity })
    let peerAvailable = false
    const surfaces: string[][] = []
    const requestIds: string[] = []
    const records: Record<string, unknown>[] = []
    const peerExecute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({
      storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
      tools: [
        ...definitions.map(tool => ({ ...tool, execute: () => ({ status: 'completed' as const, content: [] }) })),
        { name: 'peer_control', inputSchema: { type: 'object', properties: {} }, isAvailable: () => peerAvailable, execute: peerExecute },
      ],
      model: { async *stream(request) {
        surfaces.push(request.tools.map(tool => tool.name))
        requestIds.push(request.requestId!)
        const accepted = await prepare(request)
        if (surfaces.length === 1) {
          write(['file_read', 'web_fetch'])
          peerAvailable = true
        }
        await accepted()
        records.push(savedRecord())
        if (surfaces.length === 1) {
          yield { type: 'tool_call', call: { id: 'fixture-read', name: 'read', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      } },
    })
    for await (const event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue.' }], automaticTokenCompaction: false })) {
      expect(event.type).not.toBe('turn_failed')
    }
    expect(surfaces).toEqual([definitions.map(tool => tool.name), [...definitions.map(tool => tool.name), 'peer_control']])
    expect(records[1]).toEqual(records[0])
    expect(savedRecord().sourceRequestId).toBe(requestIds[0])
    expect(savedRecord().sourceRequestId).not.toBe(requestIds[1])
    expect(await read()).toBeUndefined()
    expect(peerExecute).not.toHaveBeenCalled()
  })

  it('preserves the Main-owned prefix across Renderer metadata replacements and rejects injection into new sessions', async () => {
    await sampleAndRecord()
    const original = savedRecord()
    const currentMetadata = metadata()
    const forged = { ...original, tools: [] }
    updateSessionMeta(sessionId, { metadata: { ...currentMetadata, [metadataKey]: forged } })
    expect(savedRecord()).toEqual(original)
    updateSessionMeta(sessionId, { metadata: { ...currentMetadata, [metadataKey]: null } })
    expect(savedRecord()).toEqual(original)
    const withoutPrefix = { ...currentMetadata }
    delete withoutPrefix[metadataKey]
    updateSessionMeta(sessionId, { metadata: withoutPrefix })
    expect(savedRecord()).toEqual(original)
    expect(await read()).toEqual(definitions)

    const newSessionId = `${sessionId}-injected`
    createSession({ id: newSessionId, title: 'Renderer-created fixture', createdAt: 1, updatedAt: 1,
      metadata: { [metadataKey]: { ...forged, sessionId: newSessionId } } })
    expect(getSessionMetadata(newSessionId) ?? {}).not.toHaveProperty(metadataKey)
    updateSessionMeta(newSessionId, { metadata: { [metadataKey]: { ...forged, sessionId: newSessionId } } })
    expect(getSessionMetadata(newSessionId) ?? {}).not.toHaveProperty(metadataKey)
  })

  it('invalidates a global tools inclusion change when the local-tool projection uses that policy', async () => {
    fixture.config.runtimeContextPolicy = normalizeRuntimeContextPolicy(undefined)
    patchMainSessionMetadataFields(sessionId, { set: { localToolSession: true } })
    await sampleAndRecord()
    const localToolMetadata = metadata()
    expect(await read({ metadata: localToolMetadata })).toEqual(definitions)
    fixture.config.runtimeContextPolicy.sources.find(source => source.id === 'tools')!.enabled = false
    expect(await read({ metadata: localToolMetadata })).toBeUndefined()
  })

  it('does not record unproven MCP declarations or accept a prefix without complete MCP sources', async () => {
    const sampled = await sampleAndRecord()
    const original = savedRecord()
    const mcpTool = { name: `mcp_${'a'.repeat(32)}`, description: 'Previously discovered tool.', inputSchema: { type: 'object', properties: {} } }
    const tools = [...definitions, mcpTool]
    await expect(recordHbsHarnessCoreToolPrefix({ request: { ...sampled, tools }, routeIdentity }))
      .rejects.toThrow('tool_prefix_mcp_source_unavailable')
    expect(savedRecord()).toEqual(original)
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: { ...original, tools, mcpSources: [] } } })
    expect(await read()).toBeUndefined()
  })

  it('restores complete MCP declarations after database reopening with no running catalog or execution', async () => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    mcp.runtimes.mockReturnValue([])
    getCapabilityBroker().clearSession(sessionId)
    await closeDatabase()

    expect(await read()).toEqual(mcp.tools)
    expect(mcp.resolveSource).toHaveBeenLastCalledWith({ serverId: 'fixture-mcp', sessionId, workspacePath: fixture.storageRoot })
    expect(mcp.resolveExecution).not.toHaveBeenCalled()
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it.each([false, true])('tracks the mounted service directory before discovering any leaves (dispatch disclosure: %s)', async captureDisclosure => {
    const profileRoot = path.join(fixture.storageRoot, 'profile-assets')
    const directory = getAssetDirectory({ profileRoot }, 'profile', 'mcp-server')
    fs.mkdirSync(directory, { recursive: true })
    fixture.config.localSpace = { profileAssetRoot: profileRoot }
    const asset: McpServerAsset = { id: 'lazy-docs', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Docs',
      source: 'local', scope: 'global', enabled: true, transport: 'http', url: 'https://docs.invalid/mcp' }
    const write = (changes: Partial<McpServerAsset>) => fs.writeFileSync(path.join(directory, 'docs.json'), JSON.stringify({ ...asset, ...changes }))
    write({})
    const observe = vi.fn()
    const expectStale = async () => {
      expect(await read({ observe })).toBeUndefined()
      expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
    }
    const capture = (assets: McpServerAsset[]) => captureDisclosure ? currentDisclosure(undefined, assets) : undefined
    await sampleAndRecord(definitions, undefined, await capture([]))
    patchMainSessionMetadataFields(sessionId, { set: { serviceMcpServerIds: [asset.id] } })
    await expectStale()
    await sampleAndRecord(definitions, undefined, await capture([asset]))
    const runtimes = vi.spyOn(mcpLifecycle, 'listMcpServerRuntimes').mockReturnValue([{ serverId: asset.id, status: 'running', ok: true,
      restartCount: 0, logs: [], discoveredTools: [{ name: 'first_lookup', inputSchema: { type: 'object' } }], discoveredResources: [], discoveredPrompts: [] }])
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'stale', reason: 'mcp_catalog_changed' }))
    runtimes.mockRestore()
    expect(await read()).toEqual(definitions)
    const directoryTools = [...definitions, mcpTools.projectMcpServiceCatalog([asset])!]
    await sampleAndRecord(directoryTools, undefined, await capture([asset]))
    expect(savedRecord().mcpSources).toEqual([])
    const original = savedRecord()
    patchMainSessionMetadataFields(sessionId, { set: { serviceMcpExcludedServerIds: [asset.id] } })
    await expectStale()
    patchMainSessionMetadataFields(sessionId, { remove: ['serviceMcpExcludedServerIds'] })
    expect(await read()).toEqual(directoryTools)
    write({ name: 'Renamed docs' })
    await expectStale()
    write({ enabled: false })
    await expectStale()
    write({})
    expect(await read()).toEqual(directoryTools)
    expect(savedRecord()).toEqual(original)
  })

  it.each(['direct', 'tool-catalog', 'service-catalog'] as const)('rechecks executable runtime additions for the %s surface', async surface => {
    const mcp = installMcpDeclaration()
    const selection = surface === 'direct' ? mcp.tools : [
      ...definitions, { name: 'access_tool_catalog', description: surface === 'tool-catalog' ? mcp.definition.name : 'Use the mounted services.',
        inputSchema: { type: 'object', properties: {} } },
      ...(surface === 'service-catalog' ? [mcpTools.projectMcpServiceCatalog([mcp.binding.asset])!] : []),
    ]
    await sampleAndRecord(selection, mcp.capabilities)
    const original = savedRecord()
    const added = { ...mcp.declaration, name: 'new_lookup' }
    mcp.runtimes.mockReturnValue([{ ...mcp.runtime, discoveredTools: [mcp.declaration, { ...added, _meta: { ui: { visibility: ['app'] } } },
      { ...added, name: 'unusable', inputSchema: { type: 'array' } }] }, { ...mcp.runtime, serverId: 'another-service', discoveredTools: [added] }])
    expect(await read()).toEqual(selection)
    mcp.runtimes.mockReturnValue([{ ...mcp.runtime, discoveredTools: [mcp.declaration, added] }])
    const observe = vi.fn()
    if (surface === 'service-catalog') expect(await read({ observe })).toEqual(selection)
    else {
      expect(await read({ observe })).toBeUndefined()
      expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'stale', reason: 'mcp_catalog_changed' }))
    }
    mcp.runtimes.mockReturnValue([mcp.runtime])
    expect(await read()).toEqual(selection)
    expect(savedRecord()).toEqual(original)
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it.each(['name', 'description', 'schema', 'removed'] as const)('invalidates a currently known MCP catalog with a changed %s', async (change) => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    const declaration = change === 'name' ? { ...mcp.declaration, name: 'renamed_remote_read' }
      : change === 'description' ? { ...mcp.declaration, description: 'Changed remote behavior.' }
        : { ...mcp.declaration, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }
    mcp.runtimes.mockReturnValue([{ ...mcp.runtime, discoveredTools: change === 'removed' ? [] : [declaration] }])
    expect(await read()).toBeUndefined()
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it.each(['manifestPath', 'contentHash', 'configurationDigest'] as const)('rejects changed MCP %s even without a running catalog', async (field) => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    mcp.runtimes.mockReturnValue([])
    mcp.resolveSource.mockReturnValue({ ...mcp.source, [field]: 'changed-source' })
    expect(await read()).toBeUndefined()
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it('rejects changed Host configuration while allowing runtime instance and timestamp changes', async () => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    mcp.resolveExecution.mockReturnValue({ ...mcp.binding, processDefinitionDigest: 'runtime-execution-instance-b' })
    mcp.runtimes.mockReturnValue([{ ...mcp.runtime, runtimeInstanceId: 'instance-b', pid: 999,
      startedAt: '2026-10-22T00:00:00Z', lastHealthCheckAt: '2026-10-22T01:00:00Z', durationMs: 12345, restartCount: 4,
    }])
    expect(await read()).toEqual(mcp.tools)
    expect(mcp.resolveExecution).not.toHaveBeenCalled()
    mcp.runtimes.mockReturnValue([])
    fixture.config.agentProfiles![0]!.tools = { file_read: false }
    expect(await read()).toBeUndefined()
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it('rejects a damaged historical MCP declaration when there is no running catalog', async () => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    mcp.runtimes.mockReturnValue([])
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: { ...savedRecord(),
      tools: [...definitions, { ...mcp.definition, description: 'Changed cached declaration.' }],
    } } })
    expect(await read()).toBeUndefined()
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it('rebuilds legacy MCP source projections on the next normal sampling without removing history', async () => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(mcp.tools, mcp.capabilities)
    const stored = savedRecord()
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const before = await storage.load(sessionId)
    if (!before) throw new Error('Expected retained Core history')
    const sources = stored.mcpSources as Record<string, unknown>[]
    const legacySources = sources.map(({ declarationSourceHash: _sourceHash, toolDefinitionHash: _definitionHash, ...legacy }) => ({
      ...legacy, processDefinitionDigest: 'old-runtime-execution-instance',
    }))
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: { ...stored, mcpSources: legacySources } } })
    mcp.runtimes.mockReturnValue([])
    expect(await read()).toBeUndefined()
    const next = await sampleAndRecord(mcp.tools, mcp.capabilities)
    expect(savedRecord().sourceRequestId).toBe(next.requestId)
    expect(savedRecord().mcpSources).not.toEqual(legacySources)
    const after = await storage.load(sessionId)
    expect(after?.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(metadata().unrelatedUserNote).toBe('keep')
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it('restores the complete ordered declarations after SQLite reopening without retaining transient context or execution', async () => {
    const sampled = await sampleAndRecord()
    await recordHbsHarnessCoreToolPrefix({ request: { ...sampled, tools: sampled.tools.map(tool => ({ ...tool, execute: () => { throw new Error('Must never execute') } })) }, routeIdentity })
    const stored = savedRecord()
    expect(stored.sourceRequestId).toBe(sampled.requestId)
    expect(stored).not.toHaveProperty('context')
    expect(stored).not.toHaveProperty('reasoning')
    expect(JSON.stringify(stored)).not.toContain('fixture-secret')
    expect(JSON.stringify(stored)).not.toContain('Transient notification.')
    expect((stored.tools as Record<string, unknown>[]).every(tool => !('execute' in tool))).toBe(true)
    expect(metadata().unrelatedUserNote).toBe('keep')
    getCapabilityBroker().clearSession(sessionId)
    await closeDatabase()
    expect(await read()).toEqual(definitions)
  })

  it.each([
    ['model', { model: 'gpt-6-luna', modelVersion: 'gpt-6-luna' }],
    ['endpoint', { endpointFingerprint: 'ep_fedcba9876543210' }],
  ] as const)('does not reuse a prefix for another %s', async (_label, changes) => {
    await sampleAndRecord()
    expect(await read({ routeIdentity: { ...routeIdentity, ...changes } })).toBeUndefined()
  })

  it('invalidates on the broker tool selection, selected profile tools, permissions, or workspace changes', async () => {
    await sampleAndRecord()
    getCapabilityBroker().replaceActiveTools(sessionId, ['file_read', 'web_fetch'])
    expect(await read()).toBeUndefined()
    getCapabilityBroker().replaceActiveTools(sessionId, ['file_read'])
    expect(await read()).toEqual(definitions)
    fixture.config.agentProfiles![0]!.tools = { file_read: false }
    expect(await read()).toBeUndefined()
    fixture.config.agentProfiles![0]!.tools = { file_read: true }
    expect(await read()).toEqual(definitions)
    const original = metadata()
    expect(await read({ metadata: { ...original, [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { ...(original[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY] as object), profileId: ':workspace' } } })).toBeUndefined()
    expect(await read({ metadata: { ...original, preferredWorkspaceId: 'workspace-b' } })).toBeUndefined()
  })

  it('ignores unrelated sampling, hook timeout, appearance, unselected profile, and metadata timestamps', async () => {
    await sampleAndRecord()
    fixture.config.providers.openai = { ...fixture.config.providers.openai, temperature: 0.2, maxTokens: 64 }
    fixture.config.agentHooks!.hooks[0]!.timeoutSeconds = 90
    fixture.config.appearance = { themePreset: 'dark', fontScale: 1.2 }
    fixture.config.agentProfiles![1]!.tools = { web_fetch: true }
    expect(await read({ metadata: { ...metadata(), generatedAt: 'changed-between-starts', updatedAt: 999 } })).toEqual(definitions)
  })

  it.each([
    ['future version', (value: Record<string, unknown>) => ({ ...value, schemaVersion: 99 })],
    ['another session', (value: Record<string, unknown>) => ({ ...value, sessionId: 'other-session' })],
    ['another rollout', (value: Record<string, unknown>) => ({ ...value, sourceRolloutId: 'different-rollout' })],
    ['obsolete request', (value: Record<string, unknown>) => ({ ...value, sourceRequestId: 'old-request' })],
    ['executable field', (value: Record<string, unknown>) => ({ ...value, tools: [{ ...definitions[0], execute: 'forged-executor' }] })],
    ['invalid schema', (value: Record<string, unknown>) => ({ ...value, tools: [{ name: 'read', inputSchema: 'not-a-schema' }] })],
    ['damaged record', () => 'not-an-object'],
  ] as const)('ignores %s cache records without changing session data', async (_label, corrupt) => {
    await sampleAndRecord()
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: corrupt(savedRecord()) } })
    const before = JSON.stringify(metadata())
    expect(await read()).toBeUndefined()
    expect(JSON.stringify(metadata())).toBe(before)
  })

  it('keeps a valid record when a stale request tries to overwrite it', async () => {
    const sampled = await sampleAndRecord()
    const before = JSON.stringify(savedRecord())
    await recordHbsHarnessCoreToolPrefix({ request: { ...sampled, requestId: 'not-the-current-request', tools: [] }, routeIdentity })
    expect(JSON.stringify(savedRecord())).toBe(before)
    expect(await read()).toEqual(definitions)
  })

  it('preserves unknown and malformed persisted snapshots instead of replacing them during recording', async () => {
    const sampled = await sampleAndRecord()
    const valid = savedRecord()
    const future = { ...valid, schemaVersion: 2 }
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: future } })
    await expect(recordHbsHarnessCoreToolPrefix({ request: sampled, routeIdentity })).resolves.toBeDefined()
    expect(metadata()[metadataKey]).toEqual(future)
    expect(await read()).toBeUndefined()

    const malformed = { ...valid, tools: [{ name: 'read', inputSchema: 'unrecognized-schema' }] }
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: malformed } })
    await expect(recordHbsHarnessCoreToolPrefix({ request: sampled, routeIdentity })).rejects.toThrow()
    expect(metadata()[metadataKey]).toEqual(malformed)
    expect(await read()).toBeUndefined()
  })

  it('records reusable, stale and missing prefix selection reasons without changing cache data', async () => {
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenLastCalledWith({ status: 'missing', reason: 'not_recorded' })
    const sampled = await sampleAndRecord()
    expect(await read({ observe })).toEqual(definitions)
    expect(observe).toHaveBeenLastCalledWith({ status: 'reused', reason: 'validated', sourceRequestId: sampled.requestId })
    const before = JSON.stringify(metadata())
    expect(await read({ observe, routeIdentity: { ...routeIdentity, model: 'another-model' } })).toBeUndefined()
    expect(observe).toHaveBeenLastCalledWith({ status: 'stale', reason: 'route_identity_changed', sourceRequestId: sampled.requestId })
    expect(JSON.stringify(metadata())).toBe(before)
  })

  it.each([undefined, 2, 3, 4, 5, 6, 7])('rebuilds an earlier disclosure policy (%s) and preserves the original receipt', async version => {
    await sampleAndRecord([...definitions, { name: 'generate_image', inputSchema: { type: 'object', properties: {} } }])
    const legacy = { ...savedRecord() }
    if (version === undefined) delete legacy.disclosurePolicyVersion
    else legacy.disclosurePolicyVersion = version
    patchMainSessionMetadataFields(sessionId, { set: { [metadataKey]: legacy } })
    const before = savedRecord()
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'tool_disclosure_changed' }))
    expect(savedRecord()).toEqual(before)
  })

  it('keeps identical declarations on disk and follows the newest accepted request after reopening', async () => {
    const first = await sampleAndRecord()
    const db = getDb()
    db.exec(`CREATE TRIGGER forbid_prefix_rewrite BEFORE UPDATE OF metadata ON sessions
      WHEN json_extract(OLD.metadata, '$.hbsHarnessCoreToolPrefixV1') IS NOT json_extract(NEW.metadata, '$.hbsHarnessCoreToolPrefixV1')
      BEGIN SELECT RAISE(ABORT, 'rewrote identical declarations'); END;`)
    const next = await sampleAndRecord()
    expect(next.requestId).not.toBe(first.requestId)
    expect(savedRecord().sourceRequestId).toBe(first.requestId)
    await closeDatabase()
    const observe = vi.fn()
    expect(await read({ observe })).toEqual(definitions)
    expect(observe).toHaveBeenLastCalledWith({ status: 'reused', reason: 'validated', sourceRequestId: next.requestId })
  })

  it('captures preparation failures, provider rejection and successful commits without arbitrary error text', async () => {
    const sampled = await sampleAndRecord()
    const recorder = createHbsHarnessCoreToolPrefixRecorder({ routeIdentity })
    await (await recorder({ ...sampled, tools: [...definitions, { name: 'mcp_missing_source', inputSchema: { type: 'object' } }] }))()
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'prepare', status: 'failed', reason: 'tool_prefix_mcp_source_unavailable', sourceRequestId: sampled.requestId })
    await (await recorder(sampled))('rejected')
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'commit', status: 'skipped', reason: 'provider_rejected' })
    await (await recorder(sampled))('empty')
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'commit', status: 'skipped', reason: 'no_provider_event' })
    await (await recorder(sampled))()
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'commit', status: 'recorded', reason: 'accepted_request' })
    const realPatch = database.patchMainSessionMetadataFields
    const patch = vi.spyOn(database, 'patchMainSessionMetadataFields').mockImplementation((id, change) => {
      if (change.set?.[metadataKey]) throw new Error('private connection credential')
      return realPatch(id, change)
    })
    await (await recorder(sampled))()
    expect(patch).not.toHaveBeenCalled()
    expect(metadata()).not.toHaveProperty('hbsHarnessCoreToolPrefixCaptureV1')
    await (await recorder({ ...sampled, tools: [] }))()
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'commit', status: 'failed', reason: 'commit_failed' })
    expect(JSON.stringify(readHbsHarnessCoreToolPrefixCapture(sessionId))).not.toContain('credential')
    patch.mockRestore()
    expect(await read()).toEqual(definitions)
  })

  it('validates hidden MCP catalog sources when the model only sees run_tool_script', async () => {
    const mcp = installMcpDeclaration()
    await sampleAndRecord(definitions, mcp.capabilities)
    expect(savedRecord().mcpSources).toHaveLength(1)
    mcp.runtimes.mockReturnValue([{ ...mcp.runtime, discoveredTools: [{ ...mcp.declaration, description: 'Changed remote contract' }] }])
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'stale', reason: 'mcp_catalog_changed' }))
    expect(mcp.start).not.toHaveBeenCalled()
    expect(mcp.call).not.toHaveBeenCalled()
  })

  it('records and restores Host-validated standard JSON Schema tools such as query_lsp and MCP definitions', async () => {
    const lspTool: HarnessToolDefinition = {
      name: 'query_lsp',
      description: 'Inspect workspace language server symbols.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['definition', 'references'] },
          initialization_options: { type: 'object', additionalProperties: true },
          filter: { $ref: '#/$defs/symbolFilter' },
        },
        required: ['action'],
        $defs: {
          symbolFilter: { type: 'object', additionalProperties: { type: 'string' } },
        },
      } as unknown as HarnessToolDefinition['inputSchema'],
    }
    const prepare = createHbsHarnessCoreToolPrefixRecorder({ routeIdentity })
    const core = createHarnessCore({
      storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
      tools: [
        ...definitions.map(tool => ({ ...tool, execute: () => ({ status: 'completed' as const, content: [] }) })),
        {
          ...lspTool,
          schemaValidation: 'host' as const,
          validate: () => ({ valid: true as const, issues: [], truncated: false }),
          execute: () => ({ status: 'completed' as const, content: [] }),
        },
      ],
      model: { async *stream(request) {
        const commit = await prepare(request)
        yield { type: 'text_delta', delta: 'Recorded.' }
        yield { type: 'done', finishReason: 'stop' }
        await commit('accepted')
      } },
    })
    for await (const event of core.runTurn({ sessionId, modelId: 'gpt-5.6', message: [{ type: 'text', text: 'Continue.' }], automaticTokenCompaction: false })) {
      expect(event.type).not.toBe('turn_failed')
    }
    expect(readHbsHarnessCoreToolPrefixCapture(sessionId)).toMatchObject({ stage: 'commit', status: 'recorded', reason: 'accepted_request' })
    expect(await read()).toEqual([...definitions, lspTool])
  })

  it('returns no prefix for an older session without a saved record', async () => {
    expect(await read()).toBeUndefined()
    expect(metadata().unrelatedUserNote).toBe('keep')
  })

  it('reuses a pinned liveLeanDisclosure tool prefix during and immediately after hangup, then switches cleanly once cleared by a non-live turn', async () => {
    const { LIVE_LEAN_DISCLOSURE_METADATA_KEY } = await import('../tool-bindings/live-call-tool')
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { callId } = await livePerception.start(
      { actorKind: 'secretary', actorLabel: '助手', sessionId, rootSessionId: sessionId },
      false,
      async id => ({ ok: true, callId: id }),
      async () => true,
    )
    try {
      patchMainSessionMetadataFields(sessionId, { set: { [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: true } })
      const leanDisclosure = await currentDisclosure(undefined, [], true)
      expect(leanDisclosure.directSkillsList).toBe(true)
      await sampleAndRecord(definitions, undefined, leanDisclosure)
      expect(await read()).toEqual(definitions)
    } finally {
      livePerception.end(callId!)
    }
    // Right after hangup (before any post-hangup text turn), manual compaction
    // still reuses the exact in-call recorded prefix so KV cache stays warm.
    expect(await read()).toEqual(definitions)
    // Once a post-hangup text turn clears the live-lean pin, the old lean prefix
    // is cleanly invalidated in favor of the normal chat surface.
    patchMainSessionMetadataFields(sessionId, { set: { [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: false } })
    const observe = vi.fn()
    expect(await read({ observe })).toBeUndefined()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale', reason: 'configuration_changed' }))
  })
})

describe('ProviderManager Harness Core message codec', () => {
  const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const PIXEL_DIGEST = `sha256:${createHash('sha256').update(Buffer.from(PIXEL, 'base64')).digest('hex')}`

  function paddedPngBase64(byteLength: number): string {
    if (byteLength < 58) throw new TypeError('PNG test fixture is too small.')
    const bytes = Buffer.alloc(byteLength)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
    bytes.writeUInt32BE(13, 8)
    bytes.write('IHDR', 12, 4, 'ascii')
    bytes.writeUInt32BE(1, 16)
    bytes.writeUInt32BE(1, 20)
    bytes[24] = 8
    bytes[25] = 6
    const imageDataLength = byteLength - 57
    bytes.writeUInt32BE(imageDataLength, 33)
    bytes.write('IDAT', 37, 4, 'ascii')
    const endOffset = byteLength - 12
    bytes.writeUInt32BE(0, endOffset)
    bytes.write('IEND', endOffset + 4, 4, 'ascii')
    return bytes.toString('base64')
  }

  it('round-trips canonical HBS user text and base64 images with byte-bound digest', () => {
    const content = projectHbsChatMessageToHarnessContent({
      role: 'user',
      content: 'find this place',
      images: [
        { type: 'image', mediaType: 'image/png', data: PIXEL, detail: 'original', name: 'map.png', sha256: PIXEL_DIGEST, width: 1, height: 1 },
        { type: 'image', mediaType: 'image/png', data: PIXEL, detail: 'high', name: 'second-map.png', sha256: PIXEL_DIGEST, width: 1, height: 1 },
      ],
    })

    expect(content).toEqual([
      { type: 'text', text: 'find this place' },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL }, detail: 'original', name: 'map.png', width: 1, height: 1 },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL }, detail: 'high', name: 'second-map.png', width: 1, height: 1 },
    ])
    expect(projectHarnessModelMessageToHbsChatMessage({ role: 'user', content })).toEqual({
      role: 'user',
      content: 'find this place',
      images: [
        { type: 'image', mediaType: 'image/png', data: PIXEL, detail: 'original', name: 'map.png', sha256: PIXEL_DIGEST, width: 1, height: 1 },
        { type: 'image', mediaType: 'image/png', data: PIXEL, detail: 'high', name: 'second-map.png', sha256: PIXEL_DIGEST, width: 1, height: 1 },
      ],
    })
  })

  it('keeps text-only messages canonical and accepts consecutive leading text parts', () => {
    expect(projectHbsChatMessageToHarnessContent({ role: 'assistant', content: 'hello' })).toEqual([{ type: 'text', text: 'hello' }])
    expect(projectHarnessModelMessageToHbsChatMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'hel' }, { type: 'text', text: 'lo' }],
    })).toEqual({ role: 'assistant', content: 'hello' })
  })

  it('fails closed for non-user, URL, interleaved, and invalid HBS images', () => {
    expect(isHbsChatMessageImageProjectionSupported({
      role: 'assistant', content: '', images: [{ type: 'image', mediaType: 'image/png', data: PIXEL, detail: 'auto' }],
    })).toBe(false)
    expect(isHbsChatMessageImageProjectionSupported({
      role: 'user', content: '', images: [{ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=', detail: 'auto' }],
    })).toBe(false)
    for (const image of [
      { type: 'image' as const, mediaType: 'image/jpeg' as const, data: PIXEL, detail: 'auto' as const },
      { type: 'image' as const, mediaType: 'image/png' as const, data: `${PIXEL.slice(0, -2)}J=`, detail: 'auto' as const },
      { type: 'image' as const, mediaType: 'image/png' as const, data: PIXEL, detail: 'auto' as const, width: 2, height: 1 },
      { type: 'image' as const, mediaType: 'image/png' as const, data: PIXEL, detail: 'auto' as const, sha256: `sha256:${'0'.repeat(64)}` },
    ]) {
      expect(isHbsChatMessageImageProjectionSupported({ role: 'user', content: '', images: [image] })).toBe(false)
    }

    const unsupported: HarnessModelMessage[] = [
      { role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/map.png' } }] },
      { role: 'assistant', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL } }] },
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL } }, { type: 'text', text: 'late text' }] },
    ]
    for (const message of unsupported) {
      expect(() => projectHarnessModelMessageToHbsChatMessage(message)).toThrow(TypeError)
    }
  })

  it('still rejects invalid image bytes when lists exceed the former upload budget', () => {
    const invalidImageBytes = 'aGVsbG8='
    expect(() => preflightHbsHarnessContentImageProjection(
      Array.from({ length: 9 }, () => ({ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: invalidImageBytes } })),
      'external context',
    )).toThrow('does not match validated image bytes')

    const eightMiBBase64 = Buffer.alloc(8 * 1024 * 1024).toString('base64')
    expect(() => preflightHbsHarnessContentImageProjection(
      Array.from({ length: 6 }, () => ({ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: eightMiBBase64 } })),
      'external context',
    )).toThrow('does not match validated image bytes')
  })

  it('reports full retained image usage without applying the new-upload batch allowance', () => {
    const maxImage = paddedPngBase64(RUNTIME_PROMPT_IMAGE_MAX_BYTES)
    const remainderImage = paddedPngBase64(RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES - RUNTIME_PROMPT_IMAGE_MAX_BYTES * 2)
    const currentUserBudget = preflightHbsChatMessageImageProjection({
      role: 'user',
      content: 'inspect these images',
      images: [maxImage, maxImage, remainderImage].map((data) => ({ type: 'image' as const, mediaType: 'image/png' as const, data, detail: 'auto' as const })),
    })
    expect(currentUserBudget.totalBytes).toBe(RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES)

    const combined = preflightHbsHarnessContentImageProjection(
      [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL } }],
      'external context',
      currentUserBudget,
    )
    expect(combined).toMatchObject({ imageCount: 4, totalBytes: currentUserBudget.totalBytes + Buffer.from(PIXEL, 'base64').length })
    const retained = projectHarnessModelMessageToHbsChatMessage({
      role: 'user',
      content: Array.from({ length: 9 }, () => ({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL } })),
    })
    expect(retained.images).toHaveLength(9)
  })
})
