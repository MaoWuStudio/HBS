// SPDX-License-Identifier: MPL-2.0
import { COMPUTER_USE_TOOL_NAMES } from '../computer-use/computerUseTools'
import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'
import {
  RUNTIME_DEFAULT_TOOL_NAMES,
  RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES,
  getBuiltinToolCatalogEntry,
} from './canonicalToolRegistry'
import { filterProviderVisibleToolNames } from '../providers/providerToolExposurePolicy'
import { TODO_WRITE_TOOL_NAME } from '../runtime/runtimeTodoContracts'

export const RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION = '2026-06-02.runtime-tool-surface-compiler.v0' as const

export type RuntimeToolSurfaceScenario =
  | 'coding'
  | 'read-only-investigation'
  | 'implementation'
  | 'command-verification'
  | 'plan-mode'

export interface RuntimeToolSurfaceCompilerInput {
  requestedAllowedToolsSource?: ToolSurfaceAllowedToolsSource
  requestedAllowedTools?: readonly string[]
  capabilityEntries?: readonly RuntimeCapabilityEntry[]
  toolsSourceEnabled?: boolean
  source?: string
  scenario?: RuntimeToolSurfaceScenario
  backgroundTaskAvailable?: boolean
}

export interface RuntimeToolSurfaceCompilerResult {
  schemaVersion: typeof RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION
  source: string
  generatedAt: string
  toolsSourceEnabled: boolean
  allowedTools: string[]
  capabilityEntries: RuntimeCapabilityEntry[]
  visibleToolNames: string[]
  executableToolNames: string[]
}

const DEFAULT_TOOL_NAMES = RUNTIME_DEFAULT_TOOL_NAMES
const STRUCTURED_WORKSPACE_MUTATION_TOOL_NAMES = Object.freeze([
  'file_delete',
  'file_move',
])
const CODING_TOOL_NAMES = Object.freeze([
  ...DEFAULT_TOOL_NAMES,
  ...STRUCTURED_WORKSPACE_MUTATION_TOOL_NAMES,
])
export const RUNTIME_TOOL_SURFACE_BASE_PROFILES: Readonly<
  Record<RuntimeToolSurfaceScenario, readonly string[]>
> = Object.freeze({
  // Exposure is only a candidate surface. The conditional mutation tools are
  // still removed below unless Main mounted an executable capability entry.
  coding: CODING_TOOL_NAMES,
  'read-only-investigation': Object.freeze([
    'deliver_artifact',
    'file_read',
    'glob_files',
    'search_files',
    'run_command',
    'ask_user_question',
    TODO_WRITE_TOOL_NAME,
  ]),
  implementation: CODING_TOOL_NAMES,
  'command-verification': DEFAULT_TOOL_NAMES,
  'plan-mode': Object.freeze([
    ...DEFAULT_TOOL_NAMES.filter((name) => name !== TODO_WRITE_TOOL_NAME),
    TODO_WRITE_TOOL_NAME,
  ]),
})
const COMMAND_SURFACE_ONLY_TOOL_NAMES = new Set<string>([
  'create_destructive_action_candidate',
  'inspect_destructive_action_coverage',
  'run_command',
  'task_output',
  'command_status',
  'inspect_background_command',
  'extend_background_command',
])
const NATIVE_DISPATCHABLE_TOOL_NAME_SET = new Set<string>(RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES)
const DEFAULT_TOOL_NAME_SET = new Set<string>(DEFAULT_TOOL_NAMES)
const GENERATION_TOOL_NAMES = ['generate_image', 'generate_video', 'generate_audio', 'generate_3d'] as const
const CONDITIONALLY_MOUNTED_TOOL_NAME_SET = new Set<string>([
  'browser',
  'present_browser',
  ...COMPUTER_USE_TOOL_NAMES,
  ...STRUCTURED_WORKSPACE_MUTATION_TOOL_NAMES,
  'web_search',
  'web_fetch',
  'view_image',
  'live_watch',
  'media_read',
  'extract_keyframes',
  ...GENERATION_TOOL_NAMES,
  'transcribe_media',
  'task_output',
  TODO_WRITE_TOOL_NAME,
])
const ADDITIVE_CAPABILITY_TOOL_NAME_SET = new Set<string>([
  'browser',
  'present_browser',
  ...COMPUTER_USE_TOOL_NAMES,
  'web_search',
  'web_fetch',
  'view_image',
  'live_watch',
  'media_read',
  'extract_keyframes',
  ...GENERATION_TOOL_NAMES,
  'transcribe_media',
])
type ToolSurfaceAllowedToolsSource =
  | 'explicit-caller'
  | 'ui-default'
  | 'profile-default'
  | 'session-stale'
  | 'unknown'

const HARD_ALLOWLIST_SOURCES = new Set<ToolSurfaceAllowedToolsSource>([
  'explicit-caller',
])

export function compileRuntimeToolSurface(
  input: RuntimeToolSurfaceCompilerInput,
): RuntimeToolSurfaceCompilerResult {
  const toolsSourceEnabled = input.toolsSourceEnabled !== false
  const requested = uniqueStrings(input.requestedAllowedTools ?? [])
  const capabilityEntriesInput = input.capabilityEntries ?? []
  const resolvedSurfaceTools = resolveUnifiedToolSurface(
    requested,
    capabilityEntriesInput,
    input.requestedAllowedToolsSource,
    input.requestedAllowedTools !== undefined,
    input.scenario ?? 'coding',
    input.backgroundTaskAvailable === true,
  )
  const providerVisibleTools = filterProviderVisibleToolNames(resolvedSurfaceTools)
  // Native profiles define their own surface. Explicitly mounted MCP services
  // contribute all available declarations; visibility is not execution approval.
  const allowedSet = new Set(providerVisibleTools)
  const allowedTools = toolsSourceEnabled ? [...allowedSet] : []
  const capabilityEntries = toolsSourceEnabled
    ? uniqueCapabilities(input.capabilityEntries ?? [])
        .filter((entry) => allowedSet.has(entry.name))
    : []
  return {
    schemaVersion: RUNTIME_TOOL_SURFACE_COMPILER_SCHEMA_VERSION,
    source: input.source ?? 'runtime-tool-surface-compiler',
    generatedAt: new Date().toISOString(),
    toolsSourceEnabled,
    allowedTools,
    capabilityEntries,
    visibleToolNames: uniqueStrings([
      ...allowedTools,
      ...capabilityEntries.map((entry) => entry.name),
    ]),
    executableToolNames: capabilityEntries
      .filter((entry) => entry.enabled && entry.mounted && entry.audit.executable)
      .map((entry) => entry.name),
  }
}

function resolveUnifiedToolSurface(
  requested: string[],
  capabilityEntries: readonly RuntimeCapabilityEntry[],
  source: ToolSurfaceAllowedToolsSource | undefined,
  hasRequestedAllowedTools: boolean,
  scenario: RuntimeToolSurfaceScenario,
  backgroundTaskAvailable: boolean,
): string[] {
  const hardAllowlist = source !== undefined && HARD_ALLOWLIST_SOURCES.has(source)
  if (hardAllowlist && requested.length === 0) {
    return []
  }
  const explicitSelection = hardAllowlist || (source === undefined && requested.length > 0)
  const baseToolNames = [...RUNTIME_TOOL_SURFACE_BASE_PROFILES[scenario]]
  const stateToolNames = backgroundTaskAvailable ? ['task_output'] : []
  const additiveCapabilityToolNames = capabilityEntries
    .filter(isCallableHostCapability)
    .map((entry) => entry.name)
    .filter((toolName) => ADDITIVE_CAPABILITY_TOOL_NAME_SET.has(toolName))
    .filter((toolName) => (
      source !== 'profile-default'
      || !hasRequestedAllowedTools
      || requested.includes(toolName)
    ))
  const candidateNames = explicitSelection
    ? requested
    : source === 'profile-default' && hasRequestedAllowedTools
      ? uniqueStrings([
          ...baseToolNames.filter((toolName) => requested.includes(toolName)),
          ...stateToolNames.filter((toolName) => requested.includes(toolName)),
          ...additiveCapabilityToolNames,
          ...(baseToolNames.includes(TODO_WRITE_TOOL_NAME) ? [TODO_WRITE_TOOL_NAME] : []),
        ])
      : uniqueStrings([
          ...baseToolNames,
          ...stateToolNames,
          ...additiveCapabilityToolNames,
        ])
  const names = uniqueStrings(candidateNames).filter((toolName) => {
    const entry = findCapabilityByName(capabilityEntries, toolName)
    if (entry?.kind === 'mcp.tool') {
      if (getBuiltinToolCatalogEntry(toolName)) return false
      return explicitSelection && isCallableHostCapability(entry)
    }
    if (explicitSelection && COMMAND_SURFACE_ONLY_TOOL_NAMES.has(toolName)) {
      return isCallableHostCapability(entry)
    }
    if (DEFAULT_TOOL_NAME_SET.has(toolName)) return true
    if (CONDITIONALLY_MOUNTED_TOOL_NAME_SET.has(toolName)) {
      return isCallableHostCapability(entry)
    }
    if (NATIVE_DISPATCHABLE_TOOL_NAME_SET.has(toolName)) {
      return !COMMAND_SURFACE_ONLY_TOOL_NAMES.has(toolName) || isCallableHostCapability(entry)
    }
    return explicitSelection && isCallableHostCapability(entry)
  })
  // A command may yield during the first model turn. Keep its continuation
  // beside it before taking the Provider snapshot, including after the process
  // has finished but still has output to read. Explicit caller scopes remain exact.
  if (!explicitSelection && names.includes('run_command')
      && !names.includes('task_output')
      && isCallableHostCapability(findCapabilityByName(capabilityEntries, 'task_output'))) {
    names.splice(names.indexOf('run_command') + 1, 0, 'task_output')
  }
  if (!explicitSelection) {
    names.push(...capabilityEntries
      .filter((entry) => !getBuiltinToolCatalogEntry(entry.name))
      .filter((entry) => entry.kind === 'mcp.tool' && isCallableHostCapability(entry))
      .map((entry) => entry.name))
  }
  return uniqueStrings(names)
}

function isCallableHostCapability(entry: RuntimeCapabilityEntry | undefined): boolean {
  return Boolean(
    entry
      && entry.enabled
      && entry.mounted
      && entry.audit.executable,
  )
}


function findCapabilityByName(
  capabilityEntries: readonly RuntimeCapabilityEntry[],
  toolName: string,
): RuntimeCapabilityEntry | undefined {
  return capabilityEntries.find((entry) => entry.name === toolName)
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function uniqueCapabilities(entries: readonly RuntimeCapabilityEntry[]): RuntimeCapabilityEntry[] {
  const seen = new Set<string>()
  const result: RuntimeCapabilityEntry[] = []
  for (const entry of entries) {
    const key = entry.id || entry.name
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    result.push(entry)
  }
  return result
}
