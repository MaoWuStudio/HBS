// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type {
  RuntimeCapabilityRevisionRefContext,
  RuntimeCapabilityRevisionRefInput,
  RuntimeCapabilityRevisionRefQuality,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import { createRuntimeRecoveryGuardKey } from './runtime-recovery-guard'
import {
  mapRuntimeCapabilityExecutionResultToHarnessToolResult,
} from './runtime-tool-result'
import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'

export interface RuntimeCapabilityHarnessInput {
  request: RuntimeCapabilityExecutionRequest
  result: RuntimeCapabilityExecutionResult
  toolCallId?: string
  revisionRef?: RuntimeCapabilityRevisionRefInput
}

export function createRuntimeCapabilityHarnessIdempotencyKey(
  request: RuntimeCapabilityExecutionRequest,
  options: { revisionRef?: RuntimeCapabilityRevisionRefInput } = {},
): string {
  const revisionContext = resolveRuntimeCapabilityGuardRevisionContext(request, options)
  return [
    'runtime-capability',
    request.capability.id,
    revisionContext.revisionRef || '<no-revision>',
    stableHash64(stableJson(request.args ?? {})),
  ].join(':')
}

export function createRuntimeCapabilityHarnessGuardKey(
  request: RuntimeCapabilityExecutionRequest,
  options: { revisionRef?: RuntimeCapabilityRevisionRefInput } = {},
): string {
  return createRuntimeRecoveryGuardKey({
    scope: 'runtime-capability',
    targetRef: request.capability.id,
    action: request.capability.name,
    idempotencyKey: createRuntimeCapabilityHarnessIdempotencyKey(request, options),
  })
}

export function mapRuntimeCapabilityExecutionToHarnessToolResult(
  input: RuntimeCapabilityHarnessInput,
): RuntimeHarnessToolResult {
  const revisionContext = resolveRuntimeCapabilityGuardRevisionContext(input.request, { revisionRef: input.revisionRef })
  const idempotencyKey = createRuntimeCapabilityHarnessIdempotencyKey(input.request, { revisionRef: revisionContext })
  const hostToolIntentRef = input.toolCallId
    ? `native-tool-call:${input.toolCallId}`
    : `runtime-capability:${input.request.capability.id}:${stableHash64(stableJson(input.request.args ?? {}))}`
  return mapRuntimeCapabilityExecutionResultToHarnessToolResult(input.result, {
    id: `runtime-capability-result:${input.toolCallId ?? stableHash64(`${input.result.startedAt}:${input.result.completedAt}:${idempotencyKey}`)}`,
    hostToolIntentRef,
    hostToolIntentAliases: [
      input.toolCallId,
      input.request.capability.id,
      input.request.capability.name,
      idempotencyKey,
    ].filter((value): value is string => Boolean(value)),
    idempotencyKey,
  })
}

const RUNTIME_CAPABILITY_REVISION_REF_SOURCES: Array<{
  key: string
  quality: Exclude<RuntimeCapabilityRevisionRefQuality, 'none'>
}> = [
  { key: 'expectedRevisionId', quality: 'strong' },
  { key: 'baseRevisionId', quality: 'strong' },
  { key: 'revisionId', quality: 'strong' },
  { key: 'objectRevision', quality: 'strong' },
  { key: 'fingerprint', quality: 'strong' },
  { key: 'sourceFingerprint', quality: 'strong' },
  { key: 'source_fingerprint', quality: 'strong' },
  { key: 'sourceHash', quality: 'strong' },
  { key: 'source_hash', quality: 'strong' },
  { key: 'viewRef', quality: 'locator' },
  { key: 'view_ref', quality: 'locator' },
  { key: 'observedFrom', quality: 'locator' },
  { key: 'observed_from', quality: 'locator' },
  { key: 'targetViewRef', quality: 'locator' },
  { key: 'target_view_ref', quality: 'locator' },
  { key: 'fileRef', quality: 'locator' },
  { key: 'file_ref', quality: 'locator' },
  { key: 'nodeRef', quality: 'locator' },
  { key: 'node_ref', quality: 'locator' },
  { key: 'sourceMtimeMs', quality: 'weak' },
  { key: 'source_mtime_ms', quality: 'weak' },
]

export function extractRuntimeCapabilityGuardRevisionContext(
  request: RuntimeCapabilityExecutionRequest,
): RuntimeCapabilityRevisionRefContext {
  const args = request.args ?? {}
  for (const { key, quality } of RUNTIME_CAPABILITY_REVISION_REF_SOURCES) {
    const value = args[key]
    const normalized = normalizeRuntimeCapabilityRevisionValue(value)
    if (normalized) {
      return {
        revisionRef: `${key}:${normalized}`,
        quality,
        source: key,
        explicit: false,
      }
    }
  }
  return createEmptyRuntimeCapabilityRevisionContext()
}

export function extractRuntimeCapabilityGuardRevisionRef(
  request: RuntimeCapabilityExecutionRequest,
): string | null {
  return extractRuntimeCapabilityGuardRevisionContext(request).revisionRef
}

export function resolveRuntimeCapabilityGuardRevisionContext(
  request: RuntimeCapabilityExecutionRequest,
  options: { revisionRef?: RuntimeCapabilityRevisionRefInput } = {},
): RuntimeCapabilityRevisionRefContext {
  const explicit = normalizeRuntimeCapabilityRevisionRefInput(options.revisionRef)
  if (explicit.revisionRef) return explicit
  return extractRuntimeCapabilityGuardRevisionContext(request)
}

export function resolveRuntimeCapabilityGuardRevisionRef(
  request: RuntimeCapabilityExecutionRequest,
  options: { revisionRef?: RuntimeCapabilityRevisionRefInput } = {},
): string | null {
  return resolveRuntimeCapabilityGuardRevisionContext(request, options).revisionRef
}

export function isRuntimeCapabilityRevisionRefAuthoritative(
  context: RuntimeCapabilityRevisionRefContext | null | undefined,
): boolean {
  return Boolean(context?.revisionRef) && context?.quality === 'strong'
}

export function normalizeRuntimeCapabilityRevisionRefInput(
  value: RuntimeCapabilityRevisionRefInput,
): RuntimeCapabilityRevisionRefContext {
  if (value && typeof value === 'object') {
    const revisionRef = normalizeRuntimeCapabilityRevisionValue(value.revisionRef)
    return revisionRef
      ? {
          revisionRef,
          quality: normalizeRuntimeCapabilityRevisionQuality(value.quality),
          source: value.source || 'explicit',
          explicit: typeof value.explicit === 'boolean' ? value.explicit : true,
        }
      : createEmptyRuntimeCapabilityRevisionContext()
  }
  const revisionRef = normalizeRuntimeCapabilityRevisionValue(value)
  return revisionRef
    ? {
        revisionRef,
        quality: 'none',
        source: 'explicit-string',
        explicit: true,
      }
    : createEmptyRuntimeCapabilityRevisionContext()
}

export function projectRuntimeHarnessToolResult(result: RuntimeHarnessToolResult) {
  return {
    id: result.id,
    status: result.status,
    executed: result.executed,
    retryable: result.retryable,
    userActionRequired: result.userActionRequired,
    source: result.source,
    sourceStatus: result.sourceStatus,
    hostToolIntentRef: result.hostToolIntentRef,
    idempotencyKey: result.idempotencyKey,
    error: result.error,
    issueExplanation: result.issueExplanation,
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function normalizeRuntimeCapabilityRevisionValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

function normalizeRuntimeCapabilityRevisionQuality(
  value: unknown,
): RuntimeCapabilityRevisionRefQuality {
  if (value === 'strong' || value === 'weak' || value === 'locator' || value === 'none') {
    return value
  }
  return 'none'
}

function createEmptyRuntimeCapabilityRevisionContext(): RuntimeCapabilityRevisionRefContext {
  return {
    revisionRef: null,
    quality: 'none',
    source: 'none',
    explicit: false,
  }
}

function stableHash(value: string, seed: number) {
  let hash = seed
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function stableHash64(value: string) {
  return `${stableHash(value, 0x811c9dc5)}${stableHash(value, 0x9e3779b9)}`
}
