// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderToolCallReference,
  ProviderToolCallReferenceProtocol,
} from '@shared/providers/providerToolCallReferenceContract'
import {
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from '@shared/providers/providerToolCallReference'

export type ProviderToolChunkReferenceProjection =
  | {
      readonly accepted: true
      readonly providerToolCallRef?: ProviderToolCallReference
    }
  | {
      readonly accepted: false
      readonly reason:
        | 'malformed'
        | 'tool_call_id_mismatch'
        | 'protocol_mismatch'
        | 'transcript_key_mismatch'
        | 'tool_result_reference_mismatch'
        | 'tool_result_reference_missing'
    }

export function projectProviderToolChunkReference(
  chunk: Readonly<{
    callId: string
    providerToolCallRef?: unknown
  }>,
  expectation: Readonly<{
    protocol?: ProviderToolCallReferenceProtocol
    transcriptKey?: string
  }> = {},
): ProviderToolChunkReferenceProjection {
  const validation = validateProviderToolCallReference(
    chunk.providerToolCallRef,
    {
      fieldPresent: Object.prototype.hasOwnProperty.call(chunk, 'providerToolCallRef'),
      toolCallId: chunk.callId,
      ...expectation,
    },
  )
  if (validation.status === 'invalid') {
    return { accepted: false, reason: validation.reason }
  }
  return {
    accepted: true,
    ...(validation.status === 'valid'
      ? { providerToolCallRef: validation.reference }
      : {}),
  }
}

/** One Provider dispatch may advance turns, but it cannot switch transcript authority. */
export class ProviderToolChunkReferenceScope {
  private protocol: ProviderToolCallReferenceProtocol | undefined
  private transcriptKey: string | undefined
  private readonly pendingCallIdentitiesByCallId = new Map<string, Set<string>>()

  constructor(expectation: Readonly<{
    protocol?: ProviderToolCallReferenceProtocol
    transcriptKey?: string
  }> = {}) {
    this.protocol = expectation.protocol
    this.transcriptKey = expectation.transcriptKey
  }

  projectChunk(
    chunk: Readonly<{
      type: 'tool_call' | 'tool_result'
      callId: string
      providerToolCallRef?: unknown
    }>,
  ): ProviderToolChunkReferenceProjection {
    const projection = this.remember(
      projectProviderToolChunkReference(chunk, this.expectation()),
    )
    if (!projection.accepted) return projection
    const identity = providerToolCallIdentityKey(
      chunk.callId,
      projection.providerToolCallRef,
    )
    if (chunk.type === 'tool_call') {
      const identities = this.pendingCallIdentitiesByCallId.get(chunk.callId) ?? new Set<string>()
      identities.add(identity)
      this.pendingCallIdentitiesByCallId.set(chunk.callId, identities)
      return projection
    }

    const identities = this.pendingCallIdentitiesByCallId.get(chunk.callId)
    if (!identities?.has(identity)) {
      return {
        accepted: false,
        reason: projection.providerToolCallRef
          ? 'tool_result_reference_mismatch'
          : identities?.size
            ? 'tool_result_reference_missing'
            : 'tool_result_reference_mismatch',
      }
    }
    identities.delete(identity)
    if (identities.size === 0) this.pendingCallIdentitiesByCallId.delete(chunk.callId)
    return projection
  }

  projectOptionalReference(
    value: unknown,
    fieldPresent: boolean,
  ): ProviderToolChunkReferenceProjection {
    const validation = validateProviderToolCallReference(value, {
      fieldPresent,
      ...this.expectation(),
    })
    if (validation.status === 'invalid') {
      return { accepted: false, reason: validation.reason }
    }
    return this.remember({
      accepted: true,
      ...(validation.status === 'valid'
        ? { providerToolCallRef: validation.reference }
        : {}),
    })
  }

  private expectation() {
    return {
      ...(this.protocol ? { protocol: this.protocol } : {}),
      ...(this.transcriptKey ? { transcriptKey: this.transcriptKey } : {}),
    }
  }

  private remember(
    projection: ProviderToolChunkReferenceProjection,
  ): ProviderToolChunkReferenceProjection {
    if (projection.accepted && projection.providerToolCallRef) {
      this.protocol ??= projection.providerToolCallRef.protocol
      this.transcriptKey ??= projection.providerToolCallRef.transcriptKey
    }
    return projection
  }
}
