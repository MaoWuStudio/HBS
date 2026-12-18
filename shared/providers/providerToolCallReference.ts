// SPDX-License-Identifier: MPL-2.0
import {
  PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION,
  type ProviderToolCallReference,
  type ProviderToolCallReferenceProtocol,
} from './providerToolCallReferenceContract'

const TRANSCRIPT_KEY_PATTERN = /^sha256:[a-f0-9]{64}$/
const PROTOCOLS = new Set<ProviderToolCallReferenceProtocol>([
  'openai-compatible',
  'openai-responses',
  'anthropic-messages',
  'google-generate-content',
])

export type ProviderToolCallReferenceValidation =
  | { readonly status: 'absent' }
  | {
      readonly status: 'valid'
      readonly reference: ProviderToolCallReference
    }
  | {
      readonly status: 'invalid'
      readonly reason:
        | 'malformed'
        | 'tool_call_id_mismatch'
        | 'protocol_mismatch'
        | 'transcript_key_mismatch'
    }

export interface ProviderToolCallReferenceExpectation {
  readonly fieldPresent?: boolean
  readonly toolCallId?: string
  readonly protocol?: ProviderToolCallReferenceProtocol
  readonly transcriptKey?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeProviderToolCallReference(
  value: unknown,
): ProviderToolCallReference | undefined {
  if (
    !isRecord(value)
    || value.schemaVersion !== PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION
    || value.authority !== 'host-provider-transcript'
    || typeof value.protocol !== 'string'
    || !PROTOCOLS.has(value.protocol as ProviderToolCallReferenceProtocol)
    || typeof value.transcriptKey !== 'string'
    || !TRANSCRIPT_KEY_PATTERN.test(value.transcriptKey)
    || !Number.isSafeInteger(value.turnSequence)
    || (value.turnSequence as number) < 0
    || typeof value.toolCallId !== 'string'
    || !value.toolCallId
    || value.toolCallId !== value.toolCallId.trim()
  ) {
    return undefined
  }
  return Object.freeze({
    schemaVersion: PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION,
    authority: 'host-provider-transcript',
    protocol: value.protocol as ProviderToolCallReferenceProtocol,
    transcriptKey: value.transcriptKey,
    turnSequence: value.turnSequence as number,
    toolCallId: value.toolCallId,
  })
}

/**
 * Boundary validator that preserves the security-relevant distinction between
 * a legacy payload with no reference field and a payload that supplied an
 * invalid reference. Callers inspecting an object must pass its own-property
 * result as `fieldPresent` so `{ providerToolCallRef: undefined }` is rejected.
 */
export function validateProviderToolCallReference(
  value: unknown,
  expectation: Readonly<ProviderToolCallReferenceExpectation> = {},
): ProviderToolCallReferenceValidation {
  const fieldPresent = expectation.fieldPresent ?? value !== undefined
  if (!fieldPresent) {
    return value === undefined
      ? { status: 'absent' }
      : { status: 'invalid', reason: 'malformed' }
  }
  const reference = normalizeProviderToolCallReference(value)
  if (!reference) return { status: 'invalid', reason: 'malformed' }
  if (
    expectation.toolCallId !== undefined
    && reference.toolCallId !== expectation.toolCallId
  ) {
    return { status: 'invalid', reason: 'tool_call_id_mismatch' }
  }
  if (
    expectation.protocol !== undefined
    && reference.protocol !== expectation.protocol
  ) {
    return { status: 'invalid', reason: 'protocol_mismatch' }
  }
  if (
    expectation.transcriptKey !== undefined
    && reference.transcriptKey !== expectation.transcriptKey
  ) {
    return { status: 'invalid', reason: 'transcript_key_mismatch' }
  }
  return { status: 'valid', reference }
}

export function createProviderToolCallReference(input: {
  protocol?: ProviderToolCallReferenceProtocol
  transcriptKey: string
  turnSequence: number
  toolCallId: string
}): ProviderToolCallReference {
  const normalized = normalizeProviderToolCallReference({
    schemaVersion: PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION,
    authority: 'host-provider-transcript',
    protocol: input.protocol ?? 'openai-compatible',
    ...input,
  })
  if (!normalized) {
    throw new Error('Cannot create an invalid Provider tool-call reference.')
  }
  return normalized
}

/**
 * Stable identity for UI/history collections that may contain the same
 * Provider-local call id in more than one assistant turn.
 */
export function providerToolCallIdentityKey(
  toolCallId: string,
  referenceValue?: unknown,
  referencePresent = referenceValue !== undefined,
) {
  const reference = normalizeProviderToolCallReference(referenceValue)
  if (reference?.toolCallId === toolCallId) {
    return JSON.stringify([
      'provider',
      reference.protocol,
      reference.transcriptKey,
      reference.turnSequence,
      reference.toolCallId,
    ])
  }
  if (reference) {
    return JSON.stringify([
      'provider-reference-mismatch',
      reference.protocol,
      reference.transcriptKey,
      reference.turnSequence,
      reference.toolCallId,
      toolCallId,
    ])
  }
  if (referencePresent) {
    return JSON.stringify(['provider-reference-invalid', toolCallId])
  }
  return JSON.stringify(['unscoped', toolCallId])
}
