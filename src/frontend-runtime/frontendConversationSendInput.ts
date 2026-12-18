// SPDX-License-Identifier: MPL-2.0
import type {
  HbsConversationSendInput,
} from '@hongbaoshu/frontend-api/experimental'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Narrows the build-time frontend boundary without exposing IPC DTOs. */
export function decodeFrontendConversationSendInput(raw: unknown):
  | Readonly<{ ok: true; value: HbsConversationSendInput }>
  | Readonly<{ ok: false; message: string }> {
  if (!isRecord(raw)) {
    return Object.freeze({ ok: false, message: 'A send request object is required.' })
  }
  try {
    const text = raw.text
    if (typeof text !== 'string' || !text.trim()) {
      return Object.freeze({ ok: false, message: 'Message text must not be empty.' })
    }
    const target = raw.target
    if (!isRecord(target)) {
      return Object.freeze({ ok: false, message: 'A conversation target is required.' })
    }
    const kind = target.kind
    if (kind === 'new') {
      return Object.freeze({
        ok: true,
        value: Object.freeze({
          target: Object.freeze({ kind: 'new' as const }),
          text,
        }),
      })
    }
    if (kind === 'session') {
      const sessionId = target.sessionId
      if (typeof sessionId === 'string' && sessionId.trim()) {
        return Object.freeze({
          ok: true,
          value: Object.freeze({
            target: Object.freeze({
              kind: 'session' as const,
              sessionId,
            }),
            text,
          }),
        })
      }
    }
    return Object.freeze({ ok: false, message: 'The conversation target is invalid.' })
  } catch {
    return Object.freeze({ ok: false, message: 'A send request object is required.' })
  }
}
