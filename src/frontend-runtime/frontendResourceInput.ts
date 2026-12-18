// SPDX-License-Identifier: MPL-2.0
type FrontendInputDecodeResult<T> = Readonly<
  | { ok: true; value: Readonly<T> }
  | { ok: false; message: string }
>

export function decodeIdentifierRequest(
  value: unknown,
  key: 'workspaceId' | 'sessionId' | 'modelId',
  invalidRequestMessage: string,
  invalidIdentifierMessage: string,
): FrontendInputDecodeResult<{ identifier: string }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return Object.freeze({ ok: false, message: invalidRequestMessage })
  }

  let identifier: unknown
  try {
    identifier = (value as Readonly<Record<string, unknown>>)[key]
  } catch {
    return Object.freeze({ ok: false, message: invalidRequestMessage })
  }

  if (typeof identifier !== 'string' || !identifier.trim()) {
    return Object.freeze({ ok: false, message: invalidIdentifierMessage })
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({ identifier }),
  })
}

export function decodeWorkspaceActivationRequest(
  value: unknown,
): FrontendInputDecodeResult<{ workspaceId: string }> {
  const decoded = decodeIdentifierRequest(
    value,
    'workspaceId',
    'The workspace activation request is invalid.',
    'The workspace identifier is invalid.',
  )
  if (!decoded.ok) return decoded

  return Object.freeze({
    ok: true,
    value: Object.freeze({ workspaceId: decoded.value.identifier }),
  })
}

export function decodeConversationHistoryLoadRequest(
  value: unknown,
): FrontendInputDecodeResult<{ sessionId: string }> {
  const decoded = decodeIdentifierRequest(
    value,
    'sessionId',
    'The conversation history request is invalid.',
    'The conversation identifier is invalid.',
  )
  if (!decoded.ok) return decoded

  return Object.freeze({
    ok: true,
    value: Object.freeze({ sessionId: decoded.value.identifier }),
  })
}
