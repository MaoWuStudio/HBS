// SPDX-License-Identifier: MPL-2.0
import type {
  PatchSessionStateCommandResult,
  RendererSafeSessionMetadataValue,
  SessionMetadataPatchCommand,
} from '@shared/chat/sessionHostCommands'

export type RendererSessionMetadataPatch = SessionMetadataPatchCommand

function comparableJson(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return JSON.stringify(value)
}

/**
 * Converts a Renderer projection change into field-level intent. Main applies
 * this patch to its current authoritative metadata instead of accepting a
 * stale full-row replacement from the Renderer.
 */
export function buildRendererSessionMetadataPatch(
  previous: Readonly<Record<string, unknown>> | null | undefined,
  next: Readonly<Record<string, unknown>> | null | undefined,
): RendererSessionMetadataPatch | null {
  const before = previous ?? {}
  const after = next ?? {}
  const set: Record<string, RendererSafeSessionMetadataValue> = {}
  const remove = new Set<string>()

  for (const key of Object.keys(after).sort()) {
    const nextValue = after[key]
    if (nextValue === undefined) {
      if (Object.prototype.hasOwnProperty.call(before, key)) remove.add(key)
      continue
    }
    if (Object.is(before[key], nextValue)) continue
    if (
      !Object.prototype.hasOwnProperty.call(before, key)
      || comparableJson(before[key]) !== comparableJson(nextValue)
    ) {
      set[key] = nextValue as RendererSafeSessionMetadataValue
    }
  }

  for (const key of Object.keys(before).sort()) {
    if (!Object.prototype.hasOwnProperty.call(after, key)) remove.add(key)
  }

  if (Object.keys(set).length === 0 && remove.size === 0) return null
  return {
    ...(Object.keys(set).length > 0 ? { set } : {}),
    ...(remove.size > 0 ? { remove: [...remove].sort() } : {}),
  }
}

/** Sends only field intent through the typed Host port; no database row shape crosses IPC. */
export async function persistRendererSessionMetadataPatch(input: Readonly<{
  sessionId: string
  previous: Readonly<Record<string, unknown>> | null | undefined
  next: Readonly<Record<string, unknown>> | null | undefined
  touchUpdatedAt?: boolean
  returnMetadata?: false
}>): Promise<PatchSessionStateCommandResult | null> {
  const patch = buildRendererSessionMetadataPatch(input.previous, input.next)
  if (!patch && input.touchUpdatedAt !== true) return null
  const persist = window.workbench?.patchSessionState
  if (!persist) throw new Error('Session state bridge is unavailable.')
  return persist({
    sessionId: input.sessionId,
    patch: patch ?? {},
    ...(input.returnMetadata === false ? { returnMetadata: false } : {}),
    ...(input.touchUpdatedAt === true ? { touchUpdatedAt: true } : {}),
  })
}
