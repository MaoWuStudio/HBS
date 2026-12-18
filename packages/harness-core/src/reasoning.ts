// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessReasoningEffort,
  HarnessReasoningOptions,
  HarnessReasoningSummary,
} from './types.js'

export const HARNESS_REASONING_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly HarnessReasoningEffort[])

export const HARNESS_REASONING_SUMMARIES = Object.freeze([
  'auto',
  'concise',
  'detailed',
  'none',
] as const satisfies readonly HarnessReasoningSummary[])

const reasoningEfforts = new Set<string>(HARNESS_REASONING_EFFORTS)
const reasoningSummaries = new Set<string>(HARNESS_REASONING_SUMMARIES)
const reasoningKeys = new Set<PropertyKey>([
  'enabled',
  'effort',
  'budgetTokens',
  'summary',
])

function readReasoningProperty(
  value: object,
  key: keyof HarnessReasoningOptions,
  required: boolean,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (descriptor === undefined) {
    if (required) throw new TypeError(`reasoning.${key} is required.`)
    return undefined
  }
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError(`reasoning.${key} must be an enumerable data property.`)
  }
  return descriptor.value
}

/**
 * Validates untrusted turn input and returns Core's detached immutable sampling
 * contract. Provider-specific reasoning fields are intentionally rejected.
 */
export function snapshotHarnessReasoningOptions(
  value: Readonly<HarnessReasoningOptions> | undefined,
): Readonly<HarnessReasoningOptions> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('reasoning must be a plain object.')
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('reasoning must be a plain object.')
  }
  for (const key of Reflect.ownKeys(value)) {
    if (!reasoningKeys.has(key)) {
      throw new TypeError(
        `reasoning contains unsupported property ${String(key)}.`,
      )
    }
  }

  const enabled = readReasoningProperty(value, 'enabled', true)
  if (typeof enabled !== 'boolean') {
    throw new TypeError('reasoning.enabled must be a boolean.')
  }
  const effort = readReasoningProperty(value, 'effort', true)
  if (typeof effort !== 'string' || !reasoningEfforts.has(effort)) {
    throw new TypeError(
      `reasoning.effort must be one of ${HARNESS_REASONING_EFFORTS.join(', ')}.`,
    )
  }
  const budgetTokens = readReasoningProperty(value, 'budgetTokens', false)
  if (budgetTokens !== undefined
      && (!Number.isSafeInteger(budgetTokens) || (budgetTokens as number) <= 0)) {
    throw new RangeError('reasoning.budgetTokens must be a positive safe integer.')
  }
  const summary = readReasoningProperty(value, 'summary', false)
  if (summary !== undefined
      && (typeof summary !== 'string' || !reasoningSummaries.has(summary))) {
    throw new TypeError(
      `reasoning.summary must be one of ${HARNESS_REASONING_SUMMARIES.join(', ')}.`,
    )
  }

  return Object.freeze({
    enabled,
    effort: effort as HarnessReasoningEffort,
    ...(budgetTokens === undefined ? {} : { budgetTokens: budgetTokens as number }),
    ...(summary === undefined ? {} : { summary: summary as HarnessReasoningSummary }),
  })
}
