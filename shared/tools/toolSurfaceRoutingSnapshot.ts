// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeToolSurfaceCompilerInput,
  RuntimeToolSurfaceCompilerResult,
  RuntimeToolSurfaceScenario,
} from './runtimeToolSurfaceCompiler'
import { compileRuntimeToolSurface } from './runtimeToolSurfaceCompiler'
import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'

export const TOOL_SURFACE_ROUTING_TRACE_SCHEMA_VERSION = '2026-06-18.tool-surface-routing-trace.v0' as const

export type ToolSurfaceAllowedToolsSource =
  | 'explicit-caller'
  | 'ui-default'
  | 'profile-default'
  | 'session-stale'
  | 'unknown'

export type ToolSurfaceRoutingReasonCode =
  | 'ALLOWLIST_ABSENT'
  | 'ALLOWLIST_EXPLICIT_KEPT'
  | 'ALLOWLIST_HARD_SOURCE_KEPT'
  | 'ALLOWLIST_SOFT_SOURCE_KEPT'
  | 'ALLOWLIST_SOFT_SOURCE_BASELINE_DROPPED'
  | 'COHERENCE_OK'
  | 'COHERENCE_FAIL_MISSING_CAPABILITY'

export interface ToolSurfaceRoutingReason {
  code: ToolSurfaceRoutingReasonCode
  detail?: string
}

export interface ToolSurfaceRoutingSnapshotInput {
  toolsSourceEnabled?: boolean
  requestedAllowedTools?: readonly string[]
  requestedAllowedToolsSource?: ToolSurfaceAllowedToolsSource
  capabilityEntries?: readonly RuntimeCapabilityEntry[]
  capabilityRequiredToolNames?: readonly string[]
  scenario?: RuntimeToolSurfaceScenario
  backgroundTaskAvailable?: boolean
  source?: string
}

export interface ToolSurfaceRoutingSnapshot {
  requestedAllowedToolsSource: ToolSurfaceAllowedToolsSource
  requestedAllowedTools: string[]
  compilerRequestedAllowedTools?: string[]
  droppedRequestedAllowedTools: boolean
  reasons: ToolSurfaceRoutingReason[]
  scenario: RuntimeToolSurfaceScenario
  backgroundTaskAvailable: boolean
  compiledSurface: RuntimeToolSurfaceCompilerResult
  coherence: {
    ok: boolean
    missingExecutableCapabilityTools: string[]
  }
}

export interface ToolSurfaceRoutingTrace {
  schemaVersion: typeof TOOL_SURFACE_ROUTING_TRACE_SCHEMA_VERSION
  source: string
  requestedAllowedToolsSource: ToolSurfaceAllowedToolsSource
  droppedRequestedAllowedTools: boolean
  reasonCodes: ToolSurfaceRoutingReasonCode[]
  reasons: ToolSurfaceRoutingReason[]
  requestedAllowedToolCount: number
  compilerRequestedAllowedToolCount?: number
  scenario?: RuntimeToolSurfaceScenario
  backgroundTaskAvailable?: boolean
  compiledSurface: {
    source: string
    allowedToolCount: number
    visibleToolCount: number
    executableToolCount: number
    allowedToolsPreview: string[]
    executableToolsPreview: string[]
  }
  coherence: {
    ok: boolean
    missingExecutableCapabilityToolCount: number
    missingExecutableCapabilityToolsPreview: string[]
  }
}

const HARD_ALLOWLIST_SOURCES = new Set<ToolSurfaceAllowedToolsSource>([
  'explicit-caller',
])

const SOFT_ALLOWLIST_SOURCES = new Set<ToolSurfaceAllowedToolsSource>([
  'ui-default',
  'session-stale',
  'unknown',
])

export function isHardAllowedToolsSource(source: ToolSurfaceAllowedToolsSource | undefined) {
  return HARD_ALLOWLIST_SOURCES.has(source ?? 'unknown')
}

export function shouldDropRequestedAllowedToolsForTurn(input: {
  requestedAllowedTools?: readonly string[]
  requestedAllowedToolsSource?: ToolSurfaceAllowedToolsSource
}) {
  const requestedAllowedTools = uniqueStrings(input.requestedAllowedTools ?? [])
  if (requestedAllowedTools.length === 0) {
    return false
  }
  const source = input.requestedAllowedToolsSource ?? 'unknown'
  if (!SOFT_ALLOWLIST_SOURCES.has(source)) {
    return false
  }
  return true
}

export function createToolSurfaceRoutingSnapshot(
  input: ToolSurfaceRoutingSnapshotInput,
): ToolSurfaceRoutingSnapshot {
  const requestedAllowedTools = uniqueStrings(input.requestedAllowedTools ?? [])
  const requestedAllowedToolsSource = input.requestedAllowedToolsSource ?? 'unknown'
  const droppedRequestedAllowedTools = shouldDropRequestedAllowedToolsForTurn({
    requestedAllowedTools,
    requestedAllowedToolsSource,
  })
  const compilerRequestedAllowedTools = droppedRequestedAllowedTools
    ? undefined
    : requestedAllowedTools
  const scenario = input.scenario ?? 'coding'
  const backgroundTaskAvailable = input.backgroundTaskAvailable === true
  const reasons: ToolSurfaceRoutingReason[] = []

  if (requestedAllowedTools.length === 0) {
    reasons.push({ code: 'ALLOWLIST_ABSENT' })
  } else if (droppedRequestedAllowedTools) {
    reasons.push({
      code: 'ALLOWLIST_SOFT_SOURCE_BASELINE_DROPPED',
      detail: `source=${requestedAllowedToolsSource}`,
    })
  } else if (isHardAllowedToolsSource(requestedAllowedToolsSource)) {
    reasons.push({ code: requestedAllowedToolsSource === 'explicit-caller' ? 'ALLOWLIST_EXPLICIT_KEPT' : 'ALLOWLIST_HARD_SOURCE_KEPT' })
  } else {
    reasons.push({ code: 'ALLOWLIST_SOFT_SOURCE_KEPT' })
  }

  const compilerInput: RuntimeToolSurfaceCompilerInput = {
    requestedAllowedToolsSource: requestedAllowedToolsSource,
    toolsSourceEnabled: input.toolsSourceEnabled,
    requestedAllowedTools: compilerRequestedAllowedTools,
    capabilityEntries: input.capabilityEntries,
    scenario,
    backgroundTaskAvailable,
    source: input.source ?? 'tool-surface-routing-snapshot',
  }
  const compiledSurface = compileRuntimeToolSurface(compilerInput)
  const executable = new Set(compiledSurface.executableToolNames)
  const missingExecutableCapabilityTools = uniqueStrings(input.capabilityRequiredToolNames ?? [])
    .filter((toolName) => compiledSurface.allowedTools.includes(toolName))
    .filter((toolName) => !executable.has(toolName))

  reasons.push({
    code: missingExecutableCapabilityTools.length === 0
      ? 'COHERENCE_OK'
      : 'COHERENCE_FAIL_MISSING_CAPABILITY',
    ...(missingExecutableCapabilityTools.length > 0
      ? { detail: missingExecutableCapabilityTools.join(',') }
      : {}),
  })

  return {
    requestedAllowedToolsSource,
    requestedAllowedTools,
    compilerRequestedAllowedTools: compilerRequestedAllowedTools ? [...compilerRequestedAllowedTools] : undefined,
    droppedRequestedAllowedTools,
    reasons,
    scenario,
    backgroundTaskAvailable,
    compiledSurface,
    coherence: {
      ok: missingExecutableCapabilityTools.length === 0,
      missingExecutableCapabilityTools,
    },
  }
}

export function projectToolSurfaceRoutingTrace(
  snapshot: ToolSurfaceRoutingSnapshot,
  options: {
    source?: string
    compiledSurface?: RuntimeToolSurfaceCompilerResult
    previewLimit?: number
  } = {},
): ToolSurfaceRoutingTrace {
  const previewLimit = typeof options.previewLimit === 'number' && options.previewLimit > 0
    ? Math.min(Math.floor(options.previewLimit), 50)
    : 20
  const compiledSurface = options.compiledSurface ?? snapshot.compiledSurface
  return {
    schemaVersion: TOOL_SURFACE_ROUTING_TRACE_SCHEMA_VERSION,
    source: options.source ?? compiledSurface.source,
    requestedAllowedToolsSource: snapshot.requestedAllowedToolsSource,
    droppedRequestedAllowedTools: snapshot.droppedRequestedAllowedTools,
    reasonCodes: snapshot.reasons.map((reason) => reason.code),
    reasons: snapshot.reasons.map((reason) => ({ ...reason })),
    requestedAllowedToolCount: snapshot.requestedAllowedTools.length,
    ...(snapshot.compilerRequestedAllowedTools
      ? { compilerRequestedAllowedToolCount: snapshot.compilerRequestedAllowedTools.length }
      : {}),
    scenario: snapshot.scenario,
    backgroundTaskAvailable: snapshot.backgroundTaskAvailable,
    compiledSurface: {
      source: compiledSurface.source,
      allowedToolCount: compiledSurface.allowedTools.length,
      visibleToolCount: compiledSurface.visibleToolNames.length,
      executableToolCount: compiledSurface.executableToolNames.length,
      allowedToolsPreview: compiledSurface.allowedTools.slice(0, previewLimit),
      executableToolsPreview: compiledSurface.executableToolNames.slice(0, previewLimit),
    },
    coherence: {
      ok: snapshot.coherence.ok,
      missingExecutableCapabilityToolCount: snapshot.coherence.missingExecutableCapabilityTools.length,
      missingExecutableCapabilityToolsPreview: snapshot.coherence.missingExecutableCapabilityTools.slice(0, previewLimit),
    },
  }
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
