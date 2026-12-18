// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityActionKind,
  RuntimeCapabilityEntry,
  RuntimeCapabilityKind,
} from '../runtime/runtimeCapability'
import {
  hasRuntimeCapabilityActionKindDeclaration,
  isReadOnlyActionKind,
  normalizeRuntimeCapabilityActionKind,
} from '../runtime/capabilities/runtimeCapabilityActionKind'
import { getCanonicalToolRegistryEntry } from './canonicalToolRegistry'
import { BoundedLruMap } from '../runtime/boundedLruMap'

export type { RuntimeCapabilityActionKind } from '../runtime/runtimeCapability'
export { isReadOnlyActionKind } from '../runtime/capabilities/runtimeCapabilityActionKind'

export interface RuntimeCapabilityActionClassifierInput {
  kind?: RuntimeCapabilityKind
  name: string
  description?: string
  labels?: readonly string[]
  actionKind?: RuntimeCapabilityActionKind
}

export const RUNTIME_CAPABILITY_FALLBACK_DIAGNOSTIC_KEY_LIMIT = 256
const fallbackDiagnosticKeys = new BoundedLruMap<string, true>(
  RUNTIME_CAPABILITY_FALLBACK_DIAGNOSTIC_KEY_LIMIT,
)

type RuntimeCapabilityActionDiagnosticHost = {
  process?: {
    env?: Record<string, string | undefined>
  }
  console?: {
    warn(message: string): void
  }
}

export function classifyRuntimeCapabilityActionKind(
  capability: Pick<RuntimeCapabilityEntry, 'kind' | 'name' | 'description' | 'labels' | 'actionKind'>,
): RuntimeCapabilityActionKind {
  return classifyRuntimeToolActionKind(capability)
}

/** Existing parallel-execution eligibility, independent of model visibility. */
export function isReadOnlyMcpCapabilityForParallelExecution(entry: RuntimeCapabilityEntry): boolean {
  return entry.kind === 'mcp.tool'
    && entry.enabled
    && entry.mounted
    && entry.audit.executable
    && entry.risk === 'low'
    && (entry.actionKind === 'read' || (entry.actionKind === 'mcp'
      && entry.mcpAnnotations?.readOnlyHint === true
      && entry.mcpAnnotations.destructiveHint !== true
      && entry.mcpAnnotations.openWorldHint !== true))
    && entry.destructive !== true
    && entry.labels.some((label) => /^(read-only|readonly)$/i.test(label))
    && !entry.labels.some((label) => /^(open-world|openworld)$/i.test(label))
}

export function classifyRuntimeToolActionKind(
  input: RuntimeCapabilityActionClassifierInput,
): RuntimeCapabilityActionKind {
  const declared = normalizeRuntimeCapabilityActionKind((input as { actionKind?: unknown }).actionKind)
  if (declared) return declared
  if (hasRuntimeCapabilityActionKindDeclaration(input)) {
    const fallbackKind = conservativeFallbackKind(input.kind)
    warnRuntimeCapabilityActionKindFallback(input, fallbackKind)
    return fallbackKind
  }
  if (input.kind !== 'mcp.tool') {
    const catalogActionKind = getCanonicalToolRegistryEntry(input.name.trim())?.actionKind
    if (catalogActionKind) return catalogActionKind
  }

  const fallbackKind = conservativeFallbackKind(input.kind)
  warnRuntimeCapabilityActionKindFallback(input, fallbackKind)
  return fallbackKind
}

export function resetRuntimeCapabilityActionKindFallbackDiagnosticsForTests(): void {
  fallbackDiagnosticKeys.clear()
}

function conservativeFallbackKind(
  kind: RuntimeCapabilityKind | undefined,
): RuntimeCapabilityActionKind {
  return kind === 'mcp.tool' ? 'mcp' : 'command'
}

function warnRuntimeCapabilityActionKindFallback(
  input: RuntimeCapabilityActionClassifierInput,
  fallbackKind: RuntimeCapabilityActionKind,
): void {
  if (!shouldEmitFallbackDiagnostic()) return
  const name = input.name.trim() || '<unnamed>'
  const key = `${input.kind ?? 'unknown'}:${name}:${fallbackKind}`
  if (fallbackDiagnosticKeys.get(key)) return
  fallbackDiagnosticKeys.set(key, true)
  const host = globalThis as unknown as RuntimeCapabilityActionDiagnosticHost
  host.console?.warn(
    `[runtime-capability] capability "${name}" could not resolve a valid actionKind; using conservative fallback "${fallbackKind}".`,
  )
}

function shouldEmitFallbackDiagnostic(): boolean {
  const host = globalThis as unknown as RuntimeCapabilityActionDiagnosticHost
  const env = host.process?.env
  if (!env) return false
  return env.NODE_ENV === 'development'
    || env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS === '1'
}
