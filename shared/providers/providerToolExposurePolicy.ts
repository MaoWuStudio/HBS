// SPDX-License-Identifier: MPL-2.0
import {
  CANONICAL_TOOL_REGISTRY,
  getCanonicalToolRegistryEntry,
  getCanonicalToolRegistryEntryByWireName,
} from '../tools/canonicalToolRegistry'
import {
  createNativeBuiltinRuntimeToolName,
  sanitizeNativeRuntimeToolNameSegment,
} from '../commands/nativeRuntimeToolNameContract'
import { PLAN_PERSISTENCE_NATIVE_TOOL_NAMES } from '../plans/planToolContract'

export const MODEL_HIDDEN_PLAN_PERSISTENCE_TOOL_NAMES = PLAN_PERSISTENCE_NATIVE_TOOL_NAMES

export const RETIRED_DOCUMENT_NATIVE_TOOL_NAMES = [
  'doc.index.build',
  'doc.index.show',
  'doc.nav.goto',
  'doc.nav.peek',
  'doc.txn.begin',
  'doc.edit.replace',
  'doc.edit.append',
  'doc.txn.commit',
  'doc.txn.abort',
] as const

export const MODEL_HIDDEN_DOCUMENT_TOOL_NAMES = [
  ...RETIRED_DOCUMENT_NATIVE_TOOL_NAMES,
  'document.register_output',
] as const

export const MODEL_HIDDEN_PROVIDER_TOOL_NAMES = [
  ...MODEL_HIDDEN_PLAN_PERSISTENCE_TOOL_NAMES,
  ...MODEL_HIDDEN_DOCUMENT_TOOL_NAMES,
] as const
const MODEL_HIDDEN_PROVIDER_TOOL_ALIAS_NAME_SET = new Set<string>(
  MODEL_HIDDEN_PROVIDER_TOOL_NAMES.flatMap((toolName) => [
    toolName,
    sanitizeNativeRuntimeToolNameSegment(toolName),
  ]),
)
const RETIRED_CANONICAL_PROVIDER_ALIAS_NAME_SET = new Set<string>(
  CANONICAL_TOOL_REGISTRY.flatMap((entry) => [
    entry.logicalName,
    entry.capabilityId,
  ]).filter((name) => {
    const entry = getCanonicalToolRegistryEntry(name)
      ?? CANONICAL_TOOL_REGISTRY.find((candidate) => candidate.capabilityId === name)
    return Boolean(entry && entry.wireName !== name)
  }),
)
const RETIRED_PROVIDER_TOOL_NAME_SET = new Set<string>([
  'run_workspace_command',
])

function isRetiredProviderFunctionName(name: string) {
  const normalized = name.trim()
  return normalized.startsWith('hbs_')
    || RETIRED_PROVIDER_TOOL_NAME_SET.has(normalized)
    || RETIRED_CANONICAL_PROVIDER_ALIAS_NAME_SET.has(normalized)
}

export const MODEL_HIDDEN_RUNTIME_DOMAIN_NAMES = [
  'plan.read',
  'plan.update_status',
  'doc.index',
  'doc.nav',
  'doc.edit',
  'doc.txn',
] as const

const MODEL_HIDDEN_RUNTIME_DOMAIN_NAME_SET = new Set<string>(MODEL_HIDDEN_RUNTIME_DOMAIN_NAMES)
const OMIT_PROVIDER_METADATA = Symbol('omit-provider-metadata')
const STRUCTURED_IDENTIFIER_VALUE_KEYS = new Set([
  'allowedTools',
  'toolNames',
  'toolScopes',
  'commands',
  'domains',
  'domain',
  'toolName',
  'capabilityName',
  'scopeId',
  'toolScopeId',
])
const STRUCTURED_IDENTITY_COLLECTION_KEYS = new Set([
  'tools',
  'commands',
  'domains',
  'events',
  'capabilities',
  'capabilityEntries',
  'toolScopes',
])

export function isProviderVisibleToolName(toolName: string): boolean {
  const exposure = resolveCanonicalProviderToolExposure(toolName)
  return exposure === 'model-visible' || exposure === 'dynamic'
}

export function isProviderVisibleFunctionName(functionName: string): boolean {
  if (isRetiredProviderFunctionName(functionName)) {
    return false
  }
  const exposure = resolveCanonicalProviderToolExposure(functionName)
  return exposure === 'model-visible' || exposure === 'dynamic'
}

export function isProviderReplayableFunctionName(functionName: string): boolean {
  const normalized = functionName.trim()
  if (
    MODEL_HIDDEN_PROVIDER_TOOL_ALIAS_NAME_SET.has(normalized)
    || isRetiredProviderFunctionName(normalized)
  ) {
    return false
  }
  return isProviderVisibleFunctionName(normalized)
}

function resolveCanonicalProviderToolExposure(
  name: string,
): 'model-visible' | 'dispatch-only' | 'internal' | 'dynamic' {
  const normalized = name.trim()
  if (RETIRED_PROVIDER_TOOL_NAME_SET.has(normalized)) return 'internal'
  if (MODEL_HIDDEN_PROVIDER_TOOL_ALIAS_NAME_SET.has(normalized)) return 'dispatch-only'
  const entry = getCanonicalToolRegistryEntry(normalized)
    ?? getCanonicalToolRegistryEntryByWireName(normalized)
    ?? getCanonicalToolRegistryEntryByWireName(
      createNativeBuiltinRuntimeToolName(normalized),
  )
  if (!entry) return 'dynamic'
  return entry.exposure
}

export function isProviderVisibleRuntimeDomainName(domainName: string): boolean {
  return !MODEL_HIDDEN_RUNTIME_DOMAIN_NAME_SET.has(domainName)
}

export function filterProviderVisibleToolNames<T extends string>(toolNames: readonly T[]): T[] {
  return toolNames.filter(isProviderVisibleToolName)
}

export function filterProviderVisibleCapabilityEntries<T extends { name: string }>(
  capabilityEntries: readonly T[],
): T[] {
  return capabilityEntries.filter((entry) => {
    const exposure = resolveCanonicalProviderToolExposure(entry.name)
    return exposure === 'model-visible' || exposure === 'dynamic'
  })
}

export function projectProviderVisibleToolMetadata(value: unknown): unknown {
  const projected = projectProviderVisibleToolMetadataValue(value)
  return projected === OMIT_PROVIDER_METADATA ? undefined : projected
}

function projectProviderVisibleToolMetadataValue(
  value: unknown,
  contextKey?: string,
): unknown | typeof OMIT_PROVIDER_METADATA {
  if (typeof value === 'string') {
    if (!contextKey || !STRUCTURED_IDENTIFIER_VALUE_KEYS.has(contextKey)) {
      return value
    }
    return isProviderVisibleToolName(value) && isProviderVisibleRuntimeDomainName(value)
      ? value
      : OMIT_PROVIDER_METADATA
  }
  if (Array.isArray(value)) {
    const projected: unknown[] = []
    let changed = false
    for (const item of value) {
      const projectedItem = projectProviderVisibleToolMetadataValue(item, contextKey)
      if (projectedItem === OMIT_PROVIDER_METADATA) {
        changed = true
        continue
      }
      projected.push(projectedItem)
      if (projectedItem !== item) changed = true
    }
    return changed ? projected : value
  }
  if (!value || typeof value !== 'object') {
    return value
  }

  const record = value as Record<string, unknown>
  for (const identityKey of ['toolName', 'capabilityName', 'domain']) {
    const identity = record[identityKey]
    if (
      typeof identity === 'string'
      && (!isProviderVisibleToolName(identity) || !isProviderVisibleRuntimeDomainName(identity))
    ) {
      return OMIT_PROVIDER_METADATA
    }
  }
  if (contextKey && STRUCTURED_IDENTITY_COLLECTION_KEYS.has(contextKey)) {
    for (const identityKey of ['id', 'name', 'command']) {
      const identity = record[identityKey]
      if (
        typeof identity === 'string'
        && (!isProviderVisibleToolName(identity) || !isProviderVisibleRuntimeDomainName(identity))
      ) {
        return OMIT_PROVIDER_METADATA
      }
    }
  }

  const projected: Record<string, unknown> = {}
  let changed = false
  for (const [key, child] of Object.entries(record)) {
    if (!isProviderVisibleToolName(key) || !isProviderVisibleRuntimeDomainName(key)) {
      changed = true
      continue
    }
    const projectedChild = projectProviderVisibleToolMetadataValue(child, key)
    if (projectedChild !== OMIT_PROVIDER_METADATA) {
      projected[key] = projectedChild
      if (projectedChild !== child) changed = true
    } else {
      changed = true
    }
  }
  return changed ? projected : value
}
