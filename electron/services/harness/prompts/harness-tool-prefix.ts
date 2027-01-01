// SPDX-License-Identifier: MPL-2.0
import { releaseSelectedToolPresetVersions } from '../../workspace/assets/selected-tool-preset-cache'
import { createHash } from 'node:crypto'
import { normalizeOrchestratorSettings, readSessionOrchestratorConfig, type OrchestratorPhase } from '@shared/agents/orchestratorSettings'
import { readAsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import { shouldDeclareSkillsListDirectly } from './agent-runtime-prompt'
import type { SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { secretaryCatalogEnabled, secretaryCatalogNames } from '../../secretary/secretary-tool-disclosure'
import { resolveManagementTools } from '../tool-bindings/settings-tools'
import { createRequestPrefixAssemblyReader } from './harness-request-prefix'
import { readTurnOrchestratorPhaseFromDatabase } from '../tool-bindings/orchestrator-tools'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import { isMcpToolModelVisible } from '@shared/extensions/mcpApps'
import { MCP_RESOURCE_METHODS, mcpResourceToolDefinition } from '@shared/tools/mcpResourceTools'
import path from 'node:path'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import {
  cloneFrozenJsonValue, isJsonObject, serializeCanonicalJson, snapshotHarnessReasoningOptions,
  type HarnessModelRequest, type HarnessToolDefinition, type JsonValue,
} from '@hongbaoshu/harness-core'
import { normalizeAgentProfiles, resolveDefaultAgentProfile } from '@shared/agents/agentProfiles'
import { extractAgentIdentity } from '@shared/agents/agentRuntimeAssembly'
import { resolveAgentProfileFromIdentity } from '@shared/agents/agentAssetAssembly'
import { loadSubagentProfiles } from '../agents/subagent-configuration'
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY, HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import { contextWindowCapabilityIdentityEquals, type ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { getCapabilityBroker, type HarnessCoreRequestPrefixSnapshot } from '../../ai/capability-broker'
import { projectForkSystemPromptParts } from './chat-dispatch-system-prompt-inventory'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { getBuiltinModuleManager } from '../../extensions/builtin-module-manager'
import { getDb, getSessionMetadata, patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE, HBS_HARNESS_CORE_TURNS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { getSessionHistoryLineageHead } from '../../persistence/database/session-history-lineage'
import { resolveHostMcpToolDeclarationSource } from '../mcp/mcp-host-asset-registry'
import { isLiveLeanDisclosurePinned } from '../tool-bindings/live-call-tool'
import { isUsableHbsMcpInputSchema, snapshotHbsMcpTools, type MountedMcpServiceSummary } from '../tool-bindings/mcp-tools'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../tool-bindings/workspace-runtime-tools'
import { resolveSessionRuntimeContextPolicy, resolveSessionToolSurfacePolicy } from '../agents/agent-runtime-context-policy'
import { scanSelectedToolPresets, type AssetScanEntry } from '../../workspace/assets/asset-scanner'
import { createMainOwnedWorkspaceAssetScanLease } from '../../workspace/assets/workspace-asset-scan-authority'
import { WorkspaceRegistryService } from '../../workspace/registry/workspace-registry-service'
import { resolveProfileAssetRoot } from '../../workspace/local-space/local-space'
import { resolveHostBoundWorkspaceBinding } from '../sessions/host-workspace-binding'
import { isMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'
import { listMcpServerRuntimes } from '../../tools/mcp/mcp-server-lifecycle'

const METADATA_KEY = 'hbsHarnessCoreToolPrefixV1'
const DISCLOSURE_POLICY_VERSION = 8
interface CaptureObservation {
  stage: 'prepare' | 'commit'
  status: 'ready' | 'recorded' | 'skipped' | 'failed'
  reason: string
}
const captures = new Map<string, CaptureObservation & { sourceRequestId?: string; observedAt: number }>()
export function readHbsHarnessCoreToolPrefixCapture(sessionId: string) { return captures.get(sessionId) }

export interface HbsHarnessCoreToolPrefixReadObservation {
  readonly status: 'reused' | 'missing' | 'invalid' | 'stale' | 'failed'
  readonly reason: string
  readonly sourceRequestId?: string
}

/** Diagnostic only: no schema, document text, credentials or arbitrary error messages. */
export function observeHbsHarnessCoreToolPrefixCapture(request: Readonly<HarnessModelRequest>, observation: Readonly<CaptureObservation>): void {
  captures.set(request.sessionId, { ...observation, sourceRequestId: request.requestId, observedAt: Date.now() })
}

function captureFailureReason(error: unknown, fallback: string): string {
  const known = ['tool_prefix_session_unavailable', 'tool_prefix_mcp_source_unavailable',
    'tool_prefix_mcp_source_changed', 'tool_prefix_preset_sources_unavailable',
    'tool_prefix_tools_invalid', 'tool_prefix_tool_invalid']
  return error instanceof Error && known.includes(error.message) ? error.message : fallback
}
interface McpSource {
  resourceMethod?: import('@shared/tools/mcpResourceTools').McpResourceMethod
  serverId: string
  workspacePath: string | null
  manifestPath: string
  contentHash: string
  declarationSourceHash: string
  toolName: string
  remoteName: string
  declarationHash: string
  toolDefinitionHash: string
}
interface ToolPrefix {
  forkPrompt?: ForkPromptLayout
  schemaVersion: 1
  disclosurePolicyVersion: number
  sessionId: string
  sourceRequestId: string
  sourceRolloutId: string
  routeIdentity: Readonly<ContextWindowCapabilityIdentity>
  configurationHash: string
  mcpSources: readonly McpSource[]
  tools: readonly HarnessToolDefinition[]
}
interface PreparedToolPrefix {
  readonly forkPrompt?: ForkPromptLayout
  readonly forkPromptHash: string
  readonly forkPromptJson: string
  readonly tools: readonly HarnessToolDefinition[]
  readonly toolsHash: string
  readonly toolsJson: string
  readonly configurationHash: string
  readonly mcpSources: readonly McpSource[]
  readonly mcpSourcesHash: string
  readonly mcpSourcesJson: string
}

const record = (value: unknown): Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
)
const hash = (value: unknown) => createHash('sha256')
  .update(serializeCanonicalJson(JSON.parse(JSON.stringify(value)) as JsonValue)).digest('hex')

async function toolPresetSources(sessionId: string, workspacePath: string | undefined, config: AppConfig, ids: ReadonlySet<string>) {
  if (ids.size === 0) { releaseSelectedToolPresetVersions(sessionId); return [] }
  if (!workspacePath) releaseSelectedToolPresetVersions(sessionId, 'workspace')
  const profileRoot = resolveProfileAssetRoot({ config: config.localSpace })
  const scanned = await scanSelectedToolPresets({ profileRoot }, 'profile', ids, sessionId)
  const entries: AssetScanEntry[] = [...scanned.assets]
  let hasScanErrors = scanned.errors.length > 0
  if (workspacePath) {
    const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath, sessionId, loadWorkspaces: () => registry.loadWorkspaces() })
    try {
      const workspace = await scanSelectedToolPresets({ profileRoot, workspaceRoot: path.join(lease.workspace.path, '.hongbaoshu') }, 'workspace', ids, sessionId, lease.authority)
      if (workspace.errors.length > 0) hasScanErrors = true
      entries.push(...workspace.assets)
    } finally { lease.release() }
  }
  const matched = entries.filter(entry => ids.has(entry.asset.id))
  const foundIds = new Set(matched.map(entry => entry.asset.id))
  if (hasScanErrors && [...ids].some(id => !foundIds.has(id))) {
    throw new Error('tool_prefix_preset_sources_unavailable')
  }
  return matched.map(entry => {
    const asset = record(entry.asset)
    return { scope: entry.scope, manifestPath: entry.manifestPath, id: asset.id,
      enabled: asset.enabled, readOnly: asset.readOnly, toolNames: asset.toolNames, workspaceConstraints: asset.workspaceConstraints }
  }).sort((left, right) => left.manifestPath.localeCompare(right.manifestPath))
}

export function capabilityPolicyHash(assembly?: SessionRuntimeAssemblyResult | null) {
  const policy = assembly?.capabilityPolicy
  return policy && hash({ ...policy, mcpDisabled: [...policy.mcpDisabled].sort() })
}

export function snapshotHbsToolPrefixDisclosure(
  metadata: Record<string, unknown> | null | undefined, config: AppConfig, phase: OrchestratorPhase | undefined, directSkillsList: boolean,
  mcpServices: readonly MountedMcpServiceSummary[] = [],
  assembly?: SessionRuntimeAssemblyResult | null,
  liveLeanDisclosure = false,
) {
  const selectedIds = (ids: unknown) => Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))].sort() : []
  return { sessionOrchestrator: readSessionOrchestratorConfig(metadata),
    ...(assembly?.capabilityPolicy && { capabilityPolicyHash: capabilityPolicyHash(assembly) }),
    ...(assembly?.secretarySession && { secretary: {
      permitted: assembly.permittedTools,
      deferred: secretaryCatalogNames(resolveManagementTools(true, name => assembly.permittedTools.includes(name)).names,
        secretaryCatalogEnabled(assembly, true)),
    } }),
    ...(liveLeanDisclosure && { liveLeanDisclosure: true as const }),
    serviceMcpServerIds: selectedIds(metadata?.serviceMcpServerIds), serviceMcpExcludedServerIds: selectedIds(metadata?.serviceMcpExcludedServerIds),
    mountedMcpServices: mcpServices.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    toolSurfacePolicy: resolveSessionToolSurfacePolicy(config, metadata ?? {}),
    asyncToolSurfaceVersion: readAsyncTaskSurfaceVersion(metadata),
    orchestratorSettings: normalizeOrchestratorSettings(config.orchestratorSettings), phase: phase ?? null, directSkillsList }
}
export type HbsToolPrefixDisclosure = ReturnType<typeof snapshotHbsToolPrefixDisclosure>

async function configurationHash(sessionId: string, metadata: Record<string, unknown>, config: AppConfig, hasAgentTools: boolean,
  disclosure: HbsToolPrefixDisclosure): Promise<string> {
  const broker = getCapabilityBroker().snapshot(sessionId)
  const profiles = normalizeAgentProfiles(config.agentProfiles)
  const identity = extractAgentIdentity(metadata.agentConfig)
  const profile = (identity ? resolveAgentProfileFromIdentity(profiles, identity) : undefined) ?? resolveDefaultAgentProfile(profiles)
  const agent = record(metadata.agentConfig)
  const permission = record(metadata[HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY])
  const sources = resolveSessionRuntimeContextPolicy(config, metadata).sources
  const binding = resolveHostBoundWorkspaceBinding(sessionId, undefined, metadata)
  const workspacePath = isMainSessionExecutionDirectory(binding) ? undefined : binding?.canonicalPath
  const presetIds = new Set([...(profile?.toolPresetRefs?.map(ref => ref.id) ?? []),
    ...(Array.isArray(agent.toolPresetRefs) ? agent.toolPresetRefs.filter((id): id is string => typeof id === 'string') : [])])
  return hash({
    disclosure,
    discovery: config.pluginDiscovery, surfaceBindings: config.pluginSurfaceBindings,
    activeTools: broker.activeTools, availableTools: broker.availableTools,
    builtinDefinitions: projectHbsHarnessWorkspaceToolDefinitions(broker.activeTools),
    modules: getBuiltinModuleManager().read(),
    toolPresets: await toolPresetSources(sessionId, workspacePath, config, presetIds),
    profile: profile ? {
      id: profile.id, kind: profile.kind, tools: profile.tools, toolPresetRefs: profile.toolPresetRefs,
      skillRefs: profile.skillRefs, mcpRefs: profile.mcpRefs, headlessBrowserEnabled: profile.headlessBrowserEnabled,
    } : null,
    sources: sources.filter(source => ['tools', 'skills', 'workflows'].includes(source.id))
      .map(source => ({ id: source.id, enabled: source.enabled })),
    agent: { id: agent.id, permittedTools: agent.permittedTools, toolPresetRefs: agent.toolPresetRefs,
      skillRefs: agent.skillRefs, mcpRefs: agent.mcpRefs },
    // Revision, selectedAt and approval history do not change a tool declaration.
    permission: { profileId: permission.profileId, modeId: permission.modeId },
    environments: metadata[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY],
    workspace: [workspacePath, metadata.preferredWorkspaceId, metadata.preferredProjectPath, metadata.preferredWorkspacePath,
      metadata.preferredUseWorktree, metadata.preferredExecEnvironment, metadata.permissionWorkspaceRootIds],
    assetRoot: resolveProfileAssetRoot({ config: config.localSpace }),
    ...(hasAgentTools ? { subagents: loadSubagentProfiles(config, profiles).profiles
      .filter(item => item.enabled && profiles.some(persona => persona.id === item.personaId && persona.active && (!persona.backendType || persona.backendType === 'native_agent')))
      .map(item => ({ id: item.id, name: item.name, role: item.description, model: item.model,
        thinkingTier: item.thinkingTier, contextTurns: item.contextTurns })) } : {}),
  })
}

function currentSourceRequestId(sessionId: string): string | undefined {
  const row = getDb().prepare(`SELECT sampling_checkpoint_json AS checkpoint FROM ${HBS_HARNESS_CORE_TURNS_TABLE}
    WHERE session_id = ? AND sampling_checkpoint_json IS NOT NULL ORDER BY turn_ordinal DESC LIMIT 1`).get(sessionId) as { checkpoint: string } | undefined
  if (!row) return undefined
  const checkpoint: unknown = JSON.parse(row.checkpoint)
  const id = record(checkpoint).requestId
  return typeof id === 'string' ? id : undefined
}

function toolDefinitions(value: unknown): readonly HarnessToolDefinition[] {
  if (!Array.isArray(value)) throw new TypeError('tool_prefix_tools_invalid')
  const names = new Set<string>()
  return Object.freeze(value.map((item: unknown) => {
    const tool = record(item)
    if (Object.keys(tool).some(key => !['name', 'description', 'inputSchema', 'async'].includes(key))
      || typeof tool.name !== 'string' || !tool.name.trim() || names.has(tool.name)
      || tool.description !== undefined && typeof tool.description !== 'string'
      || tool.async !== undefined && typeof tool.async !== 'boolean'
      || !isJsonObject(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new TypeError('tool_prefix_tool_invalid')
    const inputSchema = cloneFrozenJsonValue(tool.inputSchema) as unknown as HarnessToolDefinition['inputSchema']
    names.add(tool.name)
    return Object.freeze({ name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema,
      ...(tool.async === undefined ? {} : { async: tool.async }),
    })
  }))
}

interface ToolPrefixRecordInput {
  forkSource?: Omit<NonNullable<HarnessCoreRequestPrefixSnapshot['forkSource']>, 'turnId'>
  disclosure?: HbsToolPrefixDisclosure
  request: Readonly<HarnessModelRequest>
  routeIdentity: Readonly<ContextWindowCapabilityIdentity>
  capabilityEntries?: readonly RuntimeCapabilityEntry[]
}

interface ForkPromptLayout {
  inherited?: true
  capabilityPolicyHash?: string
  scopeHash: string
  systemHash: string
  blockLengths: number[]
  reasoning?: HarnessModelRequest['reasoning']
}

function forkPromptLayout(source: NonNullable<ToolPrefixRecordInput['forkSource']>, request: Readonly<HarnessModelRequest>): ForkPromptLayout | undefined {
  const systemPrompt = request.systemPrompt ?? ''
  const texts = Object.values(projectForkSystemPromptParts(source.systemParts)).map(text => text?.trim() ?? '')
  if (texts.filter(Boolean).join('\n\n') !== systemPrompt) return undefined
  const blockLengths = texts.map(text => text.length)
  return { ...(source.inherited ? { inherited: true as const } : {}),
    ...(source.capabilityPolicyHash && { capabilityPolicyHash: source.capabilityPolicyHash }),
    scopeHash: hash([source.agentId, source.roleId ?? null, source.workspacePath ?? null]),
    systemHash: hash([systemPrompt, blockLengths, request.reasoning ?? null]), blockLengths,
    ...(request.reasoning ? { reasoning: request.reasoning } : {}) }
}

interface ForkDeclarationScope {
  parentSessionId: string
  parentTurnId: string
  childSessionId?: string
  readChildAssembly?: ReturnType<typeof createRequestPrefixAssemblyReader>
  agentId: string | null
  capabilityPolicyHash?: string
  roleId?: string
  workspacePath?: string
  routeIdentity: ContextWindowCapabilityIdentity
}

function readSampledParentReasoningBaseline(context: unknown): HarnessModelRequest['reasoning'] {
  if (!Array.isArray(context)) return undefined
  const own = context.find(item => {
    const entry = record(item)
    const metadata = record(entry.metadata)
    return typeof entry.id === 'string' && entry.id.startsWith('agent-identity:')
      && metadata.placement === 'fork_prefix' && metadata.inheritedAgentTaskId === undefined
  })
  const raw = record(record(own).metadata).parentReasoningBaseline
  return raw === undefined ? undefined : snapshotHarnessReasoningOptions(raw as HarnessModelRequest['reasoning'])
}

export async function readForkDeclarationPrefix(input: ForkDeclarationScope, sampled?: HarnessCoreRequestPrefixSnapshot) {
  const parent = sampled ?? getCapabilityBroker().getHarnessCoreRequestPrefix(input.parentSessionId)
  const source = parent?.forkSource
  if (parent && source?.turnId === input.parentTurnId && contextWindowCapabilityIdentityEquals(parent.routeIdentity, input.routeIdentity)) {
    return source.workspacePath === input.workspacePath && source.agentId === input.agentId && source.roleId === input.roleId
      && source.capabilityPolicyHash === input.capabilityPolicyHash ? parent : undefined
  }
  const persisted = await readPersistedForkDeclarationPrefix(input, 'parent')
  if (persisted || !input.childSessionId || input.childSessionId === input.parentSessionId) return persisted
  return readPersistedForkDeclarationPrefix(input, 'child')
}

function restoreRecordedSystemParts(prompt: string, layout: Record<string, unknown>) {
  if (!Array.isArray(layout.blockLengths)) return undefined
  const systemParts = projectForkSystemPromptParts({})
  const currentKeys = Object.keys(systemParts) as (keyof typeof systemParts)[]
  // Older saved layouts predate the model-tuning descriptor.
  const keys = layout.blockLengths.length === currentKeys.length - 1 ? currentKeys.filter(key => key !== 'model-tuning') : currentKeys
  const recordedReasoning = snapshotHarnessReasoningOptions(layout.reasoning as HarnessModelRequest['reasoning'])
  if (layout.blockLengths.length !== keys.length || layout.systemHash !== hash([prompt, layout.blockLengths, recordedReasoning ?? null])) return undefined
  let offset = 0
  for (const [index, key] of keys.entries()) {
    const length: unknown = layout.blockLengths[index]
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return undefined
    if (!length) continue
    if (offset > 0) {
      if (!prompt.startsWith('\n\n', offset)) return undefined
      offset += 2
    }
    if (length > prompt.length - offset) return undefined
    systemParts[key] = prompt.slice(offset, offset + length)
    offset += length
  }
  if (offset !== prompt.length) return undefined
  return { systemParts, recordedReasoning }
}

/** Older accepted turns already retain a verified block layout for their Core system prompt. */
export function readRecordedSystemParts(sessionId: string, metadata: Record<string, unknown>) {
  const saved = record(metadata[METADATA_KEY])
  if (saved.sessionId !== sessionId || !saved.forkPrompt) return undefined
  const prompt = getDb().prepare(`SELECT system_prompt FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id=?`).pluck().get(sessionId)
  if (typeof prompt !== 'string') return
  try {
    const parts = restoreRecordedSystemParts(prompt, record(saved.forkPrompt))?.systemParts
    const identity = record(saved.routeIdentity)
    if (parts && typeof identity.model === 'string' && typeof identity.provider === 'string' && typeof identity.backendType === 'string') {
      return { parts, route: { backendType: identity.backendType, apiProvider: identity.provider, model: identity.model } }
    }
  } catch { /* Older unrecognized layouts can still use the configured declaration view. */ }
  return undefined
}

/** Recover only an identifiable accepted sample. Core keeps the text, the saved declaration record keeps its layout. */
async function readPersistedForkDeclarationPrefix(input: ForkDeclarationScope, target: 'parent' | 'child') {
  try {
    const sessionId = target === 'child' ? input.childSessionId : input.parentSessionId
    if (!sessionId) return undefined
    const metadata = getSessionMetadata(sessionId)
    if (!metadata) return undefined
    const layout = record(record(metadata[METADATA_KEY]).forkPrompt)
    if (layout.capabilityPolicyHash !== input.capabilityPolicyHash) return undefined
    if (target === 'child' && layout.inherited !== true) return undefined
    if (layout.scopeHash !== hash([input.agentId, input.roleId ?? null, input.workspacePath ?? null]) || !Array.isArray(layout.blockLengths)) return undefined
    let sampledRequest: string | undefined
    const tools = await readHbsHarnessCoreToolPrefix({
      sessionId, metadata, routeIdentity: input.routeIdentity, appConfig: loadConfig(),
      ...(target === 'child' ? { orchestratorPhase: null, ...(input.readChildAssembly ? { readAssembly: input.readChildAssembly } : {}) } : {}),
      observe: observation => { if (observation.status === 'reused') sampledRequest = observation.sourceRequestId },
    })
    if (!tools || !sampledRequest) return undefined
    const source = getDb().prepare(`SELECT t.turn_id AS turnId, t.sampling_checkpoint_json AS checkpoint, s.system_prompt AS systemPrompt
      FROM ${HBS_HARNESS_CORE_TURNS_TABLE} t JOIN ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} s ON s.session_id=t.session_id
      WHERE t.session_id=?${target === 'child' ? ' AND t.sampling_checkpoint_json IS NOT NULL' : ''} ORDER BY t.turn_ordinal DESC LIMIT 1`).get(sessionId) as
        { turnId: string; checkpoint: string | null; systemPrompt: string | null } | undefined
    if (!source?.checkpoint || (target === 'parent' && source.turnId !== input.parentTurnId)) return undefined
    const checkpoint = record(JSON.parse(source.checkpoint))
    if (checkpoint.requestId !== sampledRequest) return undefined
    const prompt = source.systemPrompt ?? ''
    const restored = restoreRecordedSystemParts(prompt, layout)
    if (!restored) return undefined
    const { systemParts, recordedReasoning } = restored
    const reasoning = target === 'child' ? readSampledParentReasoningBaseline(checkpoint.context) : recordedReasoning
    return { tools, reasoning, forkSource: { ...(layout.inherited === true ? { inherited: true as const } : {}),
      capabilityPolicyHash: input.capabilityPolicyHash, turnId: source.turnId, agentId: input.agentId, roleId: input.roleId, workspacePath: input.workspacePath, systemParts } }
  } catch {
    return undefined
  }
}

async function prepareToolPrefix(input: ToolPrefixRecordInput, tools: readonly HarnessToolDefinition[]): Promise<PreparedToolPrefix> {
  const { request } = input
  const metadata = getSessionMetadata(request.sessionId)
  if (!metadata) throw new Error('tool_prefix_session_unavailable')
  const mcpEntries = input.capabilityEntries?.filter(entry => entry.kind === 'mcp.tool'
    && request.tools.some(tool => tool.name === entry.name || tool.name === 'run_tool_script' || tool.name === 'access_tool_catalog')) ?? []
  if (request.tools.some(tool => tool.name.startsWith('mcp_') && !mcpEntries.some(entry => entry.name === tool.name))) throw new Error('tool_prefix_mcp_source_unavailable')
  const sources = new Map<string, ReturnType<typeof resolveHostMcpToolDeclarationSource>>()
  const definitions = new Map(tools.map(tool => [tool.name, tool]))
  const mcpSources = snapshotHbsMcpTools(mcpEntries).map(({ binding, executionCapability }, index): McpSource => {
    const entry = mcpEntries[index]!
    const sourceKey = JSON.stringify([entry.sourceRef.id, binding.workspacePath])
    let source = sources.get(sourceKey)
    if (!source) {
      source = resolveHostMcpToolDeclarationSource({ serverId: entry.sourceRef.id, sessionId: request.sessionId, workspacePath: binding.workspacePath })
      sources.set(sourceKey, source)
    }
    if (source.manifestPath !== binding.manifestPath || source.contentHash !== binding.contentHash) throw new Error('tool_prefix_mcp_source_changed')
    return {
      serverId: entry.sourceRef.id, workspacePath: binding.workspacePath,
      manifestPath: source.manifestPath, contentHash: source.contentHash, declarationSourceHash: source.configurationDigest,
      toolName: entry.name, remoteName: executionCapability.name,
      ...(binding.resourceMethod ? { resourceMethod: binding.resourceMethod } : {}),
      declarationHash: hash({ name: executionCapability.name, description: executionCapability.description ?? '', inputSchema: executionCapability.inputSchema }),
      toolDefinitionHash: hash(definitions.get(entry.name) ?? definitions.get('access_tool_catalog') ?? definitions.get('run_tool_script')),
    }
  })
  const config = loadConfig()
  const assembly = input.disclosure ? undefined : await createRequestPrefixAssemblyReader(request.sessionId, metadata)()
  // A restricted request can omit skills_list even when the session discloses
  // lookup skills. Hash the same session policy here and when reopening it.
  const disclosure = input.disclosure ?? snapshotHbsToolPrefixDisclosure(metadata, config, undefined, shouldDeclareSkillsListDirectly(assembly),
    assembly?.mcpServerAssets, assembly, isLiveLeanDisclosurePinned(metadata))
  const forkPrompt = input.forkSource ? forkPromptLayout(input.forkSource, request) : undefined
  return {
    tools,
    toolsHash: hash(tools),
    toolsJson: JSON.stringify(tools),
    mcpSources,
    mcpSourcesHash: hash(mcpSources),
    mcpSourcesJson: JSON.stringify(mcpSources),
    forkPromptHash: hash(forkPrompt ?? null),
    forkPromptJson: JSON.stringify(forkPrompt ?? null),
    ...(forkPrompt ? { forkPrompt } : {}),
    configurationHash: await configurationHash(request.sessionId, metadata, config, tools.some(tool => resolveBuiltinToolLogicalName(tool.name) === 'spawn_agent'), disclosure),
  }
}

function sameFrozenToolElements(
  left: readonly HarnessToolDefinition[] | undefined,
  right: readonly HarnessToolDefinition[],
): boolean {
  if (!left) return false
  if (left === right && Object.isFrozen(right)) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    const item = right[i]!
    if (left[i] !== item || !Object.isFrozen(item) || !Object.isFrozen(item.inputSchema)) return false
  }
  return true
}

/** Main-only cache projection. Never used to resolve, authorize or execute a tool. */
export async function recordHbsHarnessCoreToolPrefix(input: Readonly<ToolPrefixRecordInput>, prepared?: PreparedToolPrefix): Promise<Readonly<{ status: 'recorded' | 'skipped'; reason: string }>> {
  const { request, routeIdentity } = input
  if (!request.requestId) return { status: 'skipped', reason: 'source_request_missing' }
  if (currentSourceRequestId(request.sessionId) !== request.requestId) return { status: 'skipped', reason: 'source_request_changed' }
  // Copy only declarations, even if a structural caller supplied executable properties.
  const tools = prepared?.tools ?? toolDefinitions(request.tools.map(tool => ({ name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: tool.inputSchema,
    ...(tool.async === undefined ? {} : { async: tool.async }),
  })))
  const configuration = prepared ?? await prepareToolPrefix(input, tools)
  if (!prepared && currentSourceRequestId(request.sessionId) !== request.requestId) return { status: 'skipped', reason: 'source_request_changed' }
  const previous = getSessionMetadata(request.sessionId)?.[METADATA_KEY]
  const stored = record(previous)
  const snapshot: ToolPrefix = {
    schemaVersion: 1, disclosurePolicyVersion: DISCLOSURE_POLICY_VERSION, sessionId: request.sessionId, sourceRequestId: request.requestId,
    sourceRolloutId: getSessionHistoryLineageHead(getDb(), request.sessionId).rolloutId,
    routeIdentity, configurationHash: configuration.configurationHash,
    mcpSources: configuration.mcpSources, tools,
    ...(configuration.forkPrompt ? { forkPrompt: configuration.forkPrompt } : {}),
  }
  let unchanged = false
  if (previous !== undefined) {
    if (stored.schemaVersion !== 1 || stored.sessionId !== request.sessionId
      || typeof stored.sourceRequestId !== 'string' || !stored.sourceRequestId
      || typeof stored.sourceRolloutId !== 'string' || !stored.sourceRolloutId
      || typeof stored.configurationHash !== 'string' || !Array.isArray(stored.mcpSources)
      || typeof record(stored.routeIdentity).provider !== 'string') return { status: 'skipped', reason: 'stored_prefix_unrecognized' }
    const metadataHeaderMatches = stored.disclosurePolicyVersion === DISCLOSURE_POLICY_VERSION
      && stored.configurationHash === snapshot.configurationHash
      && stored.sourceRolloutId === snapshot.sourceRolloutId
      && contextWindowCapabilityIdentityEquals(stored.routeIdentity as ContextWindowCapabilityIdentity, routeIdentity)
    // Fast-path when the persisted declaration matches our already-validated
    // prepared JSON byte-for-byte, avoiding repeated deep-cloning & SHA-256 of
    // 30+ tool schemas on every step of a tool loop.
    if (metadataHeaderMatches
      && JSON.stringify(stored.tools) === configuration.toolsJson
      && JSON.stringify(stored.mcpSources) === configuration.mcpSourcesJson
      && JSON.stringify(stored.forkPrompt ?? null) === configuration.forkPromptJson) {
      unchanged = true
    } else {
      // Unknown or malformed values remain on disk for their owning version.
      toolDefinitions(stored.tools)
      unchanged = metadataHeaderMatches
        && hash(stored.forkPrompt ?? null) === configuration.forkPromptHash
        && hash(stored.tools) === configuration.toolsHash
        && hash(stored.mcpSources) === configuration.mcpSourcesHash
    }
  }
  if (unchanged) {
    // An unchanged accepted request is already durable.
    const active = getDb().prepare(`SELECT source_request_id FROM hbs_tool_prefix_request_bindings
      WHERE session_id=? AND declaration_request_id=?`).pluck().get(request.sessionId, stored.sourceRequestId) ?? stored.sourceRequestId
    if (active === request.requestId) return { status: 'recorded', reason: 'accepted_request' }
    // Keep the latest accepted request binding durable across restarts without rewriting declarations.
    getDb().prepare(`INSERT INTO hbs_tool_prefix_request_bindings(session_id, declaration_request_id, source_request_id)
      VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET declaration_request_id=excluded.declaration_request_id,
      source_request_id=excluded.source_request_id WHERE declaration_request_id IS NOT excluded.declaration_request_id
      OR source_request_id IS NOT excluded.source_request_id`).run(request.sessionId, stored.sourceRequestId, request.requestId)
  } else {
    getDb().transaction(() => {
      patchMainSessionMetadataFields(request.sessionId, { set: { [METADATA_KEY]: snapshot } })
      getDb().prepare('DELETE FROM hbs_tool_prefix_request_bindings WHERE session_id=?').run(request.sessionId)
    })()
  }
  return { status: 'recorded', reason: 'accepted_request' }
}

/** Capture configuration before sampling; unchanged tool loops do no repeated asset I/O. */
export function createHbsHarnessCoreToolPrefixRecorder(input: Readonly<{
  forkSource?: ToolPrefixRecordInput['forkSource']
  disclosure?: HbsToolPrefixDisclosure
  routeIdentity: Readonly<ContextWindowCapabilityIdentity>
  capabilityEntries?: readonly RuntimeCapabilityEntry[]
}>) {
  let prepared: PreparedToolPrefix | undefined
  let preparedToolsRef: readonly HarnessToolDefinition[] | undefined
  return async (request: Readonly<HarnessModelRequest>): Promise<(outcome?: 'accepted' | 'rejected' | 'empty') => void | Promise<void>> => {
    const recordInput = { ...input, request }
    try {
      if (!(prepared && sameFrozenToolElements(preparedToolsRef, request.tools))) {
        const cleaned = toolDefinitions(request.tools.map(tool => ({ name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: tool.inputSchema,
          ...(tool.async === undefined ? {} : { async: tool.async }),
        })))
        const toolsHash = hash(cleaned)
        if (prepared?.toolsHash !== toolsHash) {
          const next = await prepareToolPrefix(recordInput, cleaned)
          // A settings change cannot certify an existing binding's old schemas.
          if (prepared && next.configurationHash !== prepared.configurationHash) {
            observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'prepare', status: 'skipped', reason: 'configuration_changed_during_turn' })
            return () => {}
          }
          prepared = next
        }
        preparedToolsRef = request.tools.every(item => Object.isFrozen(item) && Object.isFrozen(item.inputSchema))
          ? request.tools
          : undefined
      }
    } catch (error) {
      observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'prepare', status: 'failed', reason: captureFailureReason(error, 'preparation_failed') })
      return () => {}
    }
    observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'prepare', status: 'ready', reason: 'prepared' })
    const configuration = prepared
    return async (outcome = 'accepted') => {
      if (outcome !== 'accepted') {
        observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'commit', status: 'skipped', reason: outcome === 'rejected' ? 'provider_rejected' : 'no_provider_event' })
        return
      }
      try {
        const result = await recordHbsHarnessCoreToolPrefix(recordInput, configuration)
        observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'commit', ...result })
      } catch (error) {
        observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'commit', status: 'failed', reason: captureFailureReason(error, 'commit_failed') })
      }
    }
  }
}

export async function readHbsHarnessCoreToolPrefix(input: Readonly<{
  sessionId: string
  routeIdentity: Readonly<ContextWindowCapabilityIdentity> | undefined
  metadata: Record<string, unknown>
  appConfig: AppConfig
  orchestratorPhase?: OrchestratorPhase | null
  readAssembly?: ReturnType<typeof createRequestPrefixAssemblyReader>
  observe?: (observation: HbsHarnessCoreToolPrefixReadObservation) => void
}>): Promise<readonly HarnessToolDefinition[] | undefined> {
  const value = record(input.metadata[METADATA_KEY])
  let observedRequestId = value.sourceRequestId
  const report = (status: HbsHarnessCoreToolPrefixReadObservation['status'], reason: string) => {
    try {
      input.observe?.({ status, reason, ...(typeof observedRequestId === 'string' ? { sourceRequestId: observedRequestId } : {}) })
    } catch { /* Observation cannot affect cache selection. */ }
    return undefined
  }
  try {
    if (input.metadata[METADATA_KEY] === undefined) return report('missing', 'not_recorded')
    if (value.schemaVersion !== 1 || value.sessionId !== input.sessionId
      || typeof value.sourceRequestId !== 'string' || !value.sourceRequestId
      || typeof value.sourceRolloutId !== 'string' || !value.sourceRolloutId
      || typeof value.configurationHash !== 'string'
      || !Array.isArray(value.mcpSources)) return report('invalid', 'stored_prefix_unrecognized')
    if (value.disclosurePolicyVersion !== DISCLOSURE_POLICY_VERSION) return report('stale', 'tool_disclosure_changed')
    if (!input.routeIdentity) return report('stale', 'route_identity_unavailable')
    if (!contextWindowCapabilityIdentityEquals(value.routeIdentity as ContextWindowCapabilityIdentity, input.routeIdentity)) return report('stale', 'route_identity_changed')
    const sourceRequestId = getDb().prepare(`SELECT source_request_id FROM hbs_tool_prefix_request_bindings
      WHERE session_id=? AND declaration_request_id=?`).pluck().get(input.sessionId, value.sourceRequestId) ?? value.sourceRequestId
    observedRequestId = sourceRequestId
    if (sourceRequestId !== currentSourceRequestId(input.sessionId)) return report('stale', 'source_request_changed')
    if (value.sourceRolloutId !== getSessionHistoryLineageHead(getDb(), input.sessionId).rolloutId) return report('stale', 'history_lineage_changed')
    const mcpSources = value.mcpSources
    const tools = toolDefinitions(value.tools)
    if (tools.some(tool => tool.name.startsWith('mcp_') && !mcpSources.some((source: unknown) => record(source).toolName === tool.name))) return report('invalid', 'mcp_source_missing')
    const readAssembly = input.readAssembly ?? createRequestPrefixAssemblyReader(input.sessionId, input.metadata)
    const phase = input.orchestratorPhase === undefined && readSessionOrchestratorConfig(input.metadata)?.enabled
      ? readTurnOrchestratorPhaseFromDatabase(getDb(), input.sessionId, undefined) ?? 'planning'
      : input.orchestratorPhase ?? undefined
    const assembly = await readAssembly()
    const disclosure = snapshotHbsToolPrefixDisclosure(input.metadata, input.appConfig, phase, shouldDeclareSkillsListDirectly(assembly), assembly?.mcpServerAssets, assembly, isLiveLeanDisclosurePinned(input.metadata))
    if (value.configurationHash !== await configurationHash(input.sessionId, input.metadata, input.appConfig, tools.some(tool => resolveBuiltinToolLogicalName(tool.name) === 'spawn_agent'), disclosure)) return report('stale', 'configuration_changed')
    // Reading preset versions can yield while history is rewound or another
    // request is accepted. Never attach those declarations to the new lineage.
    if (sourceRequestId !== currentSourceRequestId(input.sessionId)) return report('stale', 'source_request_changed')
    if (value.sourceRolloutId !== getSessionHistoryLineageHead(getDb(), input.sessionId).rolloutId) return report('stale', 'history_lineage_changed')
    const sources = new Map<string, ReturnType<typeof resolveHostMcpToolDeclarationSource>>()
    const definitions = new Map(tools.map(tool => [tool.name, tool]))
    const hasLeafCatalog = !definitions.has('access_mcp_service') && (mcpSources.length > 0 || definitions.has('access_tool_catalog') || definitions.has('run_tool_script'))
    const observedServers = new Set([...mcpSources.map((source: unknown) => record(source).serverId),
      ...(hasLeafCatalog ? disclosure.mountedMcpServices.map(service => service.id) : [])])
    const liveTools = new Map((observedServers.size ? listMcpServerRuntimes() : [])
      .filter(runtime => runtime.ok && observedServers.has(runtime.serverId))
      .map(runtime => [runtime.serverId, new Map(runtime.discoveredTools.filter(tool => isMcpToolModelVisible(tool._meta)).map(tool => [tool.name, tool]))]))
    const recordedRemoteNames = new Map<string, Set<string>>()
    const sourceTools = new Set<string>()
    for (const entry of mcpSources) {
      const source = record(entry)
      if (typeof source.serverId !== 'string' || !source.serverId
        || source.workspacePath !== null && typeof source.workspacePath !== 'string'
        || typeof source.toolName !== 'string' || !source.toolName.startsWith('mcp_') || sourceTools.has(source.toolName)
        || typeof source.remoteName !== 'string' || !source.remoteName
        || typeof source.declarationHash !== 'string' || !/^[a-f0-9]{64}$/u.test(source.declarationHash)
        || typeof source.toolDefinitionHash !== 'string' || !source.toolDefinitionHash
        || typeof source.declarationSourceHash !== 'string' || !source.declarationSourceHash) return report('invalid', 'mcp_source_invalid')
      sourceTools.add(source.toolName)
      if (hasLeafCatalog && source.resourceMethod === undefined) {
        const names = recordedRemoteNames.get(source.serverId) ?? new Set<string>()
        names.add(source.remoteName)
        recordedRemoteNames.set(source.serverId, names)
      }
      // Historical prefixes describe their original request; never rewrite stored schemas.
      const definition = definitions.get(source.toolName) ?? definitions.get('access_tool_catalog') ?? definitions.get('run_tool_script') ?? definitions.get('run_code')
      if (!definition || source.toolDefinitionHash !== hash(definition)) return report('invalid', 'mcp_definition_changed')
      const sourceKey = JSON.stringify([source.serverId, source.workspacePath])
      let current = sources.get(sourceKey)
      if (!current) {
        current = resolveHostMcpToolDeclarationSource({ serverId: source.serverId, sessionId: input.sessionId, workspacePath: source.workspacePath })
        sources.set(sourceKey, current)
      }
      if (source.manifestPath !== current.manifestPath || source.contentHash !== current.contentHash
        || source.declarationSourceHash !== current.configurationDigest) return report('stale', 'mcp_source_changed')
      // These are declarations from a proven historical request, solely for the
      // summary's prefix. Missing live discovery grants no execution authority.
      // An available newer catalog can still disprove the saved declaration.
      const catalog = liveTools.get(source.serverId)
      const resourceMethod = MCP_RESOURCE_METHODS.find(method => method === source.resourceMethod)
      if (source.resourceMethod !== undefined && !resourceMethod) return report('invalid', 'mcp_source_invalid')
      const declaration = resourceMethod ? mcpResourceToolDefinition(resourceMethod) : catalog?.get(source.remoteName)
      if (catalog && (!declaration || source.declarationHash !== hash({ name: declaration.name,
        description: declaration.description ?? '', inputSchema: declaration.inputSchema }))) return report('stale', 'mcp_catalog_changed')
    }
    if (hasLeafCatalog) {
      for (const [serverId, catalog] of liveTools) {
        const recorded = recordedRemoteNames.get(serverId)
        for (const tool of catalog.values()) {
          if (!recorded?.has(tool.name) && isSessionToolSelected(mcpToolPreferenceKey(serverId, tool.name), assembly?.toolPreferences)
            && isUsableHbsMcpInputSchema(tool.inputSchema)) return report('stale', 'mcp_catalog_changed')
        }
      }
    }
    report('reused', 'validated')
    return tools
  } catch (error) {
    // Missing, stale, future or malformed cache data is never a compaction gate.
    return report('failed', captureFailureReason(error, 'validation_failed'))
  }
}
