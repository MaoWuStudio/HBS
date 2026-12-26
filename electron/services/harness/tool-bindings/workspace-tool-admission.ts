// SPDX-License-Identifier: MPL-2.0
import { getBrowserControlToolDefinition } from '../../browser/browser-control-plugin'
import { getComputerUseToolDefinition } from '../../computer-use/computer-use-plugin'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { isDiscoveredHbsMcpCapability, snapshotHbsMcpTools, type MountedMcpServiceSummary } from './mcp-tools'
import type { HostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'
import path from 'node:path'
import {
  assertObjectJsonSchema,
  validateToolArguments,
  isJsonObject,
  cloneFrozenJsonValue,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import {
  createRuntimeTodoWriteJsonSchema,
  RUNTIME_TODO_WRITE_MODEL_DESCRIPTION,
  TODO_WRITE_TOOL_NAME,
} from '@shared/runtime/runtimeTodoContracts'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { isRuntimePromptImageMediaType, type RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import { createMediaReadParameters, mediaReaderDescription, nativeMediaReader, type MediaReader } from '@shared/tools/mediaRead'
import { EXTRACT_KEYFRAMES_TOOL_NAME } from '@shared/tools/extractKeyframes'
import { legacyMediaSliceValidation } from './media-read-tool'
import { getCanonicalToolRegistryEntry, type CanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { createDedicatedRuntimeToolParameters } from '@shared/tools/dedicatedRuntimeToolSchema'
import { describeTerminalOutputRead } from '../../terminal/terminal-model-context'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ClarificationRequestHandler } from '../../ai/types'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { updateRuntimeTodos } from '../long-tasks/runtime-todo-store'
import { isIssuedHbsTurnPermissionState, type HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { revalidateWorkspaceToolFilesystem } from '../../tools/workspace-files/workspace-search-snapshots'
import type { HbsCommandApprovalRequester } from '../../tools/permissions/command-approval-request'
import { getWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { runtimeCapabilityIdentityMatches } from '../runtime-control/runtime-capability-host-binding'
import type {
  MainHostDurableExecutionObserverResolver,
} from '../runtime-control/main-host-runtime-capability-execution-transaction'
import type { RuntimeCapabilityExecutionRecordOutcome } from '../runtime-events/runtime-capability-execution-recorder'
import type { HbsHarnessToolRegistration } from './tool-resolver'
import {
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  type HbsHarnessWorkspaceRuntimeToolName,
} from './workspace-runtime-tool-contract'

export interface CreateHbsHarnessWorkspaceRuntimeToolBindingInput {
  readonly sessionId: string
  /** Harness Core Turn id; distinct from the permission state's private Turn id. */
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly workspacePath: string
  /** Exact supported subset of the final Host-admitted capability entries. */
  readonly capabilityEntries: readonly Readonly<RuntimeCapabilityEntry>[]
  /** Exact supported subset after permission/profile/workspace filtering. */
  readonly executableToolNames: readonly string[]
  readonly pendingMcp?: Readonly<{
    servers: readonly MountedMcpServiceSummary[]
    resolve: (serverId: string) => Promise<RuntimeCapabilityEntry[]>
    diagnose?: (serverId: string) => Promise<Readonly<{ status: 'needs-auth' | 'unavailable'; summary: string }> | undefined>
      | Readonly<{ status: 'needs-auth' | 'unavailable'; summary: string }>
      | undefined
  }>
  /** Original formats accepted for this route, before endpoint send preparation. */
  readonly providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  /** Native document slicing is independent of proactive audio/video reading. */
  readonly providerMultimodalFileSupport?: boolean
  readonly providerMediaReadRoute?: MediaReader
  readonly youtubeDisabled?: boolean
  readonly providerMediaReadDisabled?: boolean
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  /** Main-owned per-dispatch approval channel; never obtained from a Provider adapter. */
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly clarificationRequestHandler?: ClarificationRequestHandler
  readonly updateRuntimeTodos?: typeof updateRuntimeTodos
  readonly recordRuntimeCapabilityExecution?: (input: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>) => RuntimeCapabilityExecutionRecordOutcome
  readonly dispatchSignal?: AbortSignal
  readonly model?: string
  readonly apiProvider?: string
  readonly reasoningEffort?: string
}

export interface AdmittedRuntimeTool {
  readonly capability: RuntimeCapabilityEntry
  readonly registration: Readonly<HbsHarnessToolRegistration>
  readonly mcpBinding?: HostMcpServerToolBinding
}

export interface WorkspaceRuntimeToolSnapshot {
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly workspacePath: string
  readonly capabilities: readonly RuntimeCapabilityEntry[]
  readonly toolsByCapabilityId: ReadonlyMap<string, Readonly<AdmittedRuntimeTool>>
  readonly providerImageMediaTypes?: ReadonlySet<RuntimePromptImageMediaType>
  readonly providerMultimodalFileSupport?: boolean
  readonly providerMediaReadRoute?: MediaReader
  readonly youtubeDisabled?: boolean
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly clarificationRequestHandler?: ClarificationRequestHandler
  readonly updateRuntimeTodos: typeof updateRuntimeTodos
  readonly recordRuntimeCapabilityExecution: NonNullable<
    CreateHbsHarnessWorkspaceRuntimeToolBindingInput['recordRuntimeCapabilityExecution']
  >
  readonly dispatchSignal?: AbortSignal
  readonly model?: string
  readonly apiProvider?: string
  readonly reasoningEffort?: string
}

export function requireToolBindingIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value !== value.trim()
    || /[\0\r\n]/u.test(value)
  ) {
    throw new TypeError(`${label} must be a normalized identifier.`)
  }
  return value
}

function requireOptionalIdentifier(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireToolBindingIdentifier(value, label)
}

function sameHostPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function isCurrentWorkspaceExecutionContext(context: Readonly<ToolExecutionContext>): boolean {
  try {
    return getWorkspaceFilesystemAuthorityPort().isCurrentContext(context)
  } catch {
    return false
  }
}

function snapshotCapability(entry: Readonly<RuntimeCapabilityEntry>): RuntimeCapabilityEntry {
  return cloneFrozenJsonValue(
    entry as unknown as JsonValue,
  ) as unknown as RuntimeCapabilityEntry
}

function snapshotProviderImageMediaTypes(
  value: readonly RuntimePromptImageMediaType[] | undefined,
): ReadonlySet<RuntimePromptImageMediaType> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((mediaType) => !isRuntimePromptImageMediaType(mediaType))) {
    throw new TypeError('providerImageMediaTypes must contain only supported runtime image media types.')
  }
  return new Set(value)
}

const SUPPORTED_HOST_RUNTIME_TOOL_NAMES: ReadonlySet<string> = new Set(
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
)

function isCanonicalHostRuntimeTool(
  capability: Readonly<RuntimeCapabilityEntry>,
  canonical: Readonly<CanonicalToolRegistryEntry>,
): boolean {
  if (!SUPPORTED_HOST_RUNTIME_TOOL_NAMES.has(canonical.logicalName)) return false
  const expected = createBuiltinCapability(canonical.logicalName)
  return runtimeCapabilityIdentityMatches(expected, capability)
    && capability.kind === 'builtin.tool'
    && capability.actionKind === expected.actionKind
    && capability.destructive === expected.destructive
    && capability.concurrencySafe === expected.concurrencySafe
    && capability.enabled === true
    && capability.mounted === true
    && capability.trust === 'builtin'
    && capability.sourceRef.kind === 'builtin'
    && capability.sourceRef.id === 'profile-tools'
    && capability.sourceRef.source === 'builtin'
    && capability.audit.executable === true
    && capability.audit.state === 'ready'
    && canonical.exposure === 'model-visible'
    && canonical.schema !== null
}

function createHostToolParameters(
  logicalName: HbsHarnessWorkspaceRuntimeToolName,
  capability: RuntimeCapabilityEntry,
  view: 'model' | 'validation' = 'model',
): Record<string, unknown> {
  if (logicalName === 'browser' || logicalName === 'present_browser') {
    const definition = getBrowserControlToolDefinition(logicalName)
    if (!definition) throw new Error('browser_control_plugin_not_installed_or_enabled')
    return definition.parameters
  }
  if (isComputerUseToolName(logicalName)) {
    const definition = getComputerUseToolDefinition(logicalName, view)
    if (!definition) throw new Error('computer_use_plugin_not_installed_or_enabled')
    // A previously installed desktop plugin can still declare the old controls.
    if (logicalName === 'observe' && isJsonObject(definition.parameters.properties)) {
      const { resolution: _old, screenshot_resolution: _preset, ...properties } = definition.parameters.properties
      return { ...definition.parameters, properties }
    }
    return definition.parameters
  }
  if (logicalName === TODO_WRITE_TOOL_NAME) return createRuntimeTodoWriteJsonSchema()
  return createDedicatedRuntimeToolParameters(capability)
}

function hostToolDescription(
  logicalName: HbsHarnessWorkspaceRuntimeToolName,
  canonical: Readonly<CanonicalToolRegistryEntry>,
): string | undefined {
  if (logicalName === 'browser' || logicalName === 'present_browser') return getBrowserControlToolDefinition(logicalName)?.description
  if (isComputerUseToolName(logicalName)) return getComputerUseToolDefinition(logicalName)?.description
  if (logicalName === TODO_WRITE_TOOL_NAME) return RUNTIME_TODO_WRITE_MODEL_DESCRIPTION
  if (logicalName === 'file_read') return describeTerminalOutputRead(canonical.description)
  return canonical.description
}

export function snapshotAdmittedTools(
  input: Readonly<Pick<CreateHbsHarnessWorkspaceRuntimeToolBindingInput,
    'capabilityEntries' | 'executableToolNames' | 'providerMediaReadRoute' | 'providerMediaReadDisabled' | 'youtubeDisabled'>>,
): readonly Readonly<AdmittedRuntimeTool>[] {
  if (!Array.isArray(input.capabilityEntries) || !Array.isArray(input.executableToolNames)) {
    throw new TypeError('The admitted tool surface must contain arrays.')
  }
  const supportedNames = new Set<string>(HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES)
  for (const entry of input.capabilityEntries) {
    if (isDiscoveredHbsMcpCapability(entry)) supportedNames.add(entry.name)
  }
  if (
    input.executableToolNames.some((name) => !supportedNames.has(name))
    || input.capabilityEntries.some((entry) => !supportedNames.has(entry.name))
  ) {
    throw new Error('hbs_workspace_runtime_tool_surface_contains_unsupported_capability')
  }
  const executableNames = new Set(input.executableToolNames)
  if (executableNames.size !== input.executableToolNames.length) {
    throw new Error('hbs_workspace_runtime_tool_surface_not_exact')
  }
  const admitted: Readonly<AdmittedRuntimeTool>[] = []
  const capabilityIds = new Set<string>()
  const wireNames = new Set<string>()

  for (const logicalName of HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES) {
    if (!executableNames.has(logicalName)) continue
    const matches = input.capabilityEntries.filter((entry) => entry.name === logicalName)
    if (matches.length !== 1) {
      throw new Error(
        matches.length === 0
          ? `hbs_workspace_runtime_tool_capability_missing:${logicalName}`
          : `hbs_workspace_runtime_tool_capability_ambiguous:${logicalName}`,
      )
    }
    const canonical = getCanonicalToolRegistryEntry(logicalName)
    if (!canonical || !isCanonicalHostRuntimeTool(matches[0]!, canonical)) {
      throw new Error(`hbs_workspace_runtime_tool_capability_invalid:${logicalName}`)
    }
    const capability = snapshotCapability(matches[0]!)
    if (capabilityIds.has(capability.id) || wireNames.has(canonical.wireName)) {
      throw new Error(`hbs_workspace_runtime_tool_identity_collision:${logicalName}`)
    }
    capabilityIds.add(capability.id)
    wireNames.add(canonical.wireName)
    const inputSchema = logicalName === 'media_read'
      ? createMediaReadParameters(input.providerMediaReadRoute, nativeMediaReader(input.providerMediaReadRoute) === 'google' && !input.youtubeDisabled)
      : createHostToolParameters(logicalName, capability)
    assertObjectJsonSchema(inputSchema)
    const desktopSchema = logicalName === 'observe' || logicalName === 'act'
      ? createHostToolParameters(logicalName, capability, 'validation') : undefined
    if (desktopSchema) assertObjectJsonSchema(desktopSchema)
    const description = logicalName === 'media_read'
      ? mediaReaderDescription(input.providerMediaReadRoute, canonical.description)
      : hostToolDescription(logicalName, canonical)
    admitted.push(Object.freeze({
      capability,
      registration: Object.freeze({
        capabilityId: capability.id,
        ...(logicalName === 'file_read' && executableNames.has('media_read') && !input.providerMediaReadDisabled && nativeMediaReader(input.providerMediaReadRoute) === 'google'
          ? legacyMediaSliceValidation(inputSchema) : {}),
        // Validate existing desktop calls without putting legacy controls back on the model surface.
        ...(desktopSchema
          ? {
              schemaValidation: 'host' as const,
              validate(args: unknown) {
                if (logicalName === 'observe' && isJsonObject(args)) {
                  const { resolution, screenshot_resolution, ...rest } = args
                  const hint = resolution ?? screenshot_resolution
                  if ((resolution === undefined || screenshot_resolution === undefined)
                    && typeof hint === 'string' && ['low', 'medium', 'high', 'ultra_high'].includes(hint)) {
                    return validateToolArguments(desktopSchema, rest)
                  }
                }
                return validateToolArguments(desktopSchema, args)
              },
            } : {}),
        ...(logicalName === CLARIFICATION_TOOL_NAME ? { executionKind: 'interaction' as const } : {}),
        definition: Object.freeze({
          name: canonical.wireName,
          ...(logicalName === CLARIFICATION_TOOL_NAME ? { async: true } : {}),
          ...(description ? { description } : {}),
          inputSchema,
        }),
        ...(canonical.concurrencySafe === true || logicalName === CLARIFICATION_TOOL_NAME
          ? { concurrency: 'parallel_safe' as const }
          : {}),
      }),
    }))
  }
  if (
    input.capabilityEntries.length !== executableNames.size
    || input.capabilityEntries.some((entry) => !executableNames.has(entry.name))
  ) {
    throw new Error('hbs_workspace_runtime_tool_surface_not_exact')
  }
  const mcpEntries = input.capabilityEntries.filter(entry => entry.kind === 'mcp.tool')
  const mcpSnapshots = snapshotHbsMcpTools(mcpEntries)
  for (const [index, entry] of mcpEntries.entries()) {
    const { binding, registration, executionCapability } = mcpSnapshots[index]!
    if (capabilityIds.has(entry.id) || wireNames.has(registration.definition.name)) {
      throw new Error(`hbs_workspace_runtime_tool_identity_collision:${entry.name}`)
    }
    capabilityIds.add(entry.id)
    wireNames.add(registration.definition.name)
    admitted.push(Object.freeze({ capability: snapshotCapability(executionCapability), registration, mcpBinding: binding }))
  }
  return Object.freeze(admitted)
}

function assertInitialAuthority(
  input: Readonly<CreateHbsHarnessWorkspaceRuntimeToolBindingInput>,
  sessionId: string,
  workspacePath: string,
): void {
  if (
    !Number.isSafeInteger(input.runtimeAuthorityGeneration)
    || input.runtimeAuthorityGeneration < 0
    || getMainSessionRuntimeAuthorityGeneration(sessionId) !== input.runtimeAuthorityGeneration
  ) {
    throw new Error('hbs_workspace_runtime_tool_generation_invalid')
  }
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || !revalidateWorkspaceToolFilesystem(input.permissionState)
    || input.permissionState.sessionId !== sessionId
  ) {
    throw new Error('hbs_workspace_runtime_tool_permission_invalid')
  }
  if (
    !isCurrentWorkspaceExecutionContext(input.executionContext)
    || input.executionContext.sessionId !== sessionId
    || input.executionContext.workspaceId !== input.permissionState.workspaceId
    || !input.executionContext.workspaceRoot
    || !sameHostPath(input.executionContext.workspaceRoot, workspacePath)
    || !sameHostPath(input.permissionState.workspaceRoot, workspacePath)
  ) {
    throw new Error('hbs_workspace_runtime_tool_workspace_invalid')
  }
}

export function currentAuthorityFailure(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  signal: AbortSignal,
): string | null {
  if (signal.aborted || snapshot.dispatchSignal?.aborted) {
    return 'hbs_workspace_runtime_tool_cancelled'
  }
  if (
    getMainSessionRuntimeAuthorityGeneration(snapshot.sessionId)
      !== snapshot.runtimeAuthorityGeneration
  ) {
    return 'hbs_workspace_runtime_authority_revoked'
  }
  if (
    !isIssuedHbsTurnPermissionState(snapshot.permissionState)
    || !revalidateWorkspaceToolFilesystem(snapshot.permissionState)
    || snapshot.permissionState.sessionId !== snapshot.sessionId
  ) {
    return 'hbs_workspace_runtime_permission_changed'
  }
  if (
    !isCurrentWorkspaceExecutionContext(snapshot.executionContext)
    || snapshot.executionContext.sessionId !== snapshot.sessionId
    || snapshot.executionContext.workspaceId !== snapshot.permissionState.workspaceId
    || !snapshot.executionContext.workspaceRoot
    || !sameHostPath(snapshot.executionContext.workspaceRoot, snapshot.workspacePath)
    || !sameHostPath(snapshot.permissionState.workspaceRoot, snapshot.workspacePath)
  ) {
    return 'hbs_workspace_runtime_workspace_changed'
  }
  return null
}

export function admitWorkspaceRuntimeTools(
  input: Readonly<CreateHbsHarnessWorkspaceRuntimeToolBindingInput>,
) {
  const sessionId = requireToolBindingIdentifier(input.sessionId, 'sessionId')
  const turnId = requireToolBindingIdentifier(input.turnId, 'turnId')
  const workspacePath = requireToolBindingIdentifier(input.workspacePath, 'workspacePath')
  const model = requireOptionalIdentifier(input.model, 'model')
  const reasoningEffort = requireOptionalIdentifier(input.reasoningEffort, 'reasoningEffort')
  if (
    input.clarificationRequestHandler !== undefined
    && typeof input.clarificationRequestHandler !== 'function'
  ) throw new TypeError('clarificationRequestHandler must be a function.')
  if (
    input.updateRuntimeTodos !== undefined
    && typeof input.updateRuntimeTodos !== 'function'
  ) throw new TypeError('updateRuntimeTodos must be a function.')
  if (
    input.recordRuntimeCapabilityExecution !== undefined
    && typeof input.recordRuntimeCapabilityExecution !== 'function'
  ) throw new TypeError('recordRuntimeCapabilityExecution must be a function.')
  assertInitialAuthority(input, sessionId, workspacePath)
  const tools = snapshotAdmittedTools(input).filter(tool => tool.capability.name !== 'media_read'
    || Boolean(input.providerMediaReadRoute && !input.providerMediaReadDisabled))
  const providerImageMediaTypes = snapshotProviderImageMediaTypes(input.providerImageMediaTypes)
  if (
    tools.some((tool) => tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'view_image' || tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME))
    && (!providerImageMediaTypes || providerImageMediaTypes.size === 0)
  ) {
    throw new Error('hbs_workspace_runtime_view_image_media_types_unavailable')
  }
  if (
    tools.some((tool) => tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command')
    && typeof input.requestCommandApproval !== 'function'
  ) {
    throw new Error('hbs_workspace_runtime_command_approval_unavailable')
  }
  if ((tools.length > 0 || input.pendingMcp?.servers.length) && !input.recordRuntimeCapabilityExecution) {
    throw new Error('hbs_workspace_runtime_tool_audit_recorder_unavailable')
  }
  const capabilities = Object.freeze(tools.map((tool) => tool.capability))
  const toolsByCapabilityId = new Map(tools.map((tool) => [
    tool.capability.id,
    tool,
  ]))
  const snapshot: Readonly<WorkspaceRuntimeToolSnapshot> = Object.freeze({
    sessionId,
    turnId,
    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
    permissionState: input.permissionState,
    executionContext: input.executionContext,
    workspacePath,
    capabilities,
    toolsByCapabilityId,
    ...(providerImageMediaTypes ? { providerImageMediaTypes } : {}),
    ...(input.providerMultimodalFileSupport === true ? { providerMultimodalFileSupport: true } : {}),
    ...(!input.providerMediaReadDisabled && input.executableToolNames.includes('media_read') && input.providerMediaReadRoute
      ? { providerMediaReadRoute: input.providerMediaReadRoute, youtubeDisabled: input.youtubeDisabled } : {}),
    ...(input.resolveDurableExecutionObserver
      ? { resolveDurableExecutionObserver: input.resolveDurableExecutionObserver }
      : {}),
    ...(input.requestCommandApproval
      ? { requestCommandApproval: input.requestCommandApproval }
      : {}),
    ...(input.clarificationRequestHandler
      ? { clarificationRequestHandler: input.clarificationRequestHandler }
      : {}),
    updateRuntimeTodos: input.updateRuntimeTodos ?? updateRuntimeTodos,
    recordRuntimeCapabilityExecution: input.recordRuntimeCapabilityExecution!,
    ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
    ...(model ? { model } : {}),
    ...(input.apiProvider && { apiProvider: input.apiProvider }),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  })
  return { tools, snapshot }
}
