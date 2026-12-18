// SPDX-License-Identifier: MPL-2.0
import type { RuntimeHarnessToolResult } from '../runtimeHarnessToolResult'

export const RUNTIME_LONG_TASK_HARNESS_ACTION_HINTS_SCHEMA_VERSION = '2026-06-11.long-task-harness-action-hints.v1' as const

export interface RuntimeLongTaskHarnessActionHints {
  schemaVersion: typeof RUNTIME_LONG_TASK_HARNESS_ACTION_HINTS_SCHEMA_VERSION
  lastSafeActionRef?: string
  sideEffectRefs: string[]
}

export interface RuntimeLongTaskHarnessActionHintsInput {
  existing?: unknown
  toolResults?: Array<RuntimeHarnessToolResult | null | undefined>
  maxSideEffectRefs?: number
}

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SIDE_EFFECT_ACTION_PATTERN = /(?:^|[:._-])(?:add|append|apply|assign|commit|create|delegate|delete|edit|extend|modify|patch|promote|remove|replace|report|run|save|start|stop|sync|update|write)(?:$|[:._-])/iu
const READ_ONLY_ACTION_PATTERN = /(?:^|[:._-])(?:get|list|read|search|inspect|observe|preview)(?:$|[:._-])/iu

export function buildRuntimeLongTaskHarnessActionHints(
  input: RuntimeLongTaskHarnessActionHintsInput,
): RuntimeLongTaskHarnessActionHints | undefined {
  const existing = sanitizeRuntimeLongTaskHarnessActionHints(input.existing)
  const sideEffectRefs = new Set(existing?.sideEffectRefs ?? [])
  let lastSafeActionRef = existing?.lastSafeActionRef

  for (const result of input.toolResults ?? []) {
    const safeResult = sanitizeToolResult(result)
    if (!safeResult) {
      continue
    }
    if (safeResult.status === 'success' && safeResult.executed) {
      lastSafeActionRef = actionRefForToolResult(safeResult)
    }
    if (safeResult.executed && isLikelySideEffectingToolResult(safeResult)) {
      sideEffectRefs.add(sideEffectRefForToolResult(safeResult))
    }
  }

  const limitedSideEffectRefs = [...sideEffectRefs]
    .filter(isSafeRef)
    .slice(0, Math.max(1, Math.trunc(input.maxSideEffectRefs ?? 24)))
  const safeLastSafeActionRef = isSafeRef(lastSafeActionRef) ? lastSafeActionRef : undefined

  if (!safeLastSafeActionRef && limitedSideEffectRefs.length === 0) {
    return undefined
  }

  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_ACTION_HINTS_SCHEMA_VERSION,
    ...(safeLastSafeActionRef ? { lastSafeActionRef: safeLastSafeActionRef } : {}),
    sideEffectRefs: limitedSideEffectRefs,
  }
}

export function sanitizeRuntimeLongTaskHarnessActionHints(
  value: unknown,
): RuntimeLongTaskHarnessActionHints | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_HARNESS_ACTION_HINTS_SCHEMA_VERSION) {
    return undefined
  }
  const lastSafeActionRef = typeof value.lastSafeActionRef === 'string' && isSafeRef(value.lastSafeActionRef)
    ? value.lastSafeActionRef
    : undefined
  const sideEffectRefs = safeRefList(value.sideEffectRefs)
  if (!lastSafeActionRef && sideEffectRefs.length === 0) {
    return undefined
  }
  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_ACTION_HINTS_SCHEMA_VERSION,
    ...(lastSafeActionRef ? { lastSafeActionRef } : {}),
    sideEffectRefs,
  }
}

function sanitizeToolResult(value: RuntimeHarnessToolResult | null | undefined): RuntimeHarnessToolResult | undefined {
  if (!value || !value.id || !value.hostToolIntentRef || !value.source || !value.status) {
    return undefined
  }
  return value
}

function actionRefForToolResult(result: RuntimeHarnessToolResult) {
  return hashedRef('last_safe_action', [
    result.source,
    result.sourceStatus ?? result.status,
    result.idempotencyKey,
    result.hostToolIntentRef,
    result.id,
  ])
}

function sideEffectRefForToolResult(result: RuntimeHarnessToolResult) {
  return hashedRef('side_effect', [
    result.source,
    result.sourceStatus ?? result.status,
    result.idempotencyKey,
    result.hostToolIntentRef,
    result.id,
  ])
}

function isLikelySideEffectingToolResult(result: RuntimeHarnessToolResult) {
  const actionText = [
    result.hostToolIntentRef,
    result.id,
    result.idempotencyKey,
    ...(result.hostToolIntentAliases ?? []),
  ].join(' ')
  if (READ_ONLY_ACTION_PATTERN.test(actionText) && !SIDE_EFFECT_ACTION_PATTERN.test(actionText)) {
    return false
  }
  return SIDE_EFFECT_ACTION_PATTERN.test(actionText)
}

function hashedRef(prefix: string, parts: Array<string | undefined>) {
  return `${prefix}:fnv1a32:${hashText(parts.filter(Boolean).join('|'))}`
}

function safeRefList(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter(isSafeRef))]
}

function isSafeRef(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REF_PATTERN.test(value.trim())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
