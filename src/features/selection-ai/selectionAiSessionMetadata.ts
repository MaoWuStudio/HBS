// SPDX-License-Identifier: MPL-2.0
import type { SelectionAiSurface } from '@/features/selection-ai/selectionAiExecutionProfile'
import { isLocalToolSessionMetadata } from '@/features/sessions/localToolSessionMetadata'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isSelectionAiRunMetadata(
  metadata: unknown,
  surface?: SelectionAiSurface,
): metadata is Record<string, unknown> {
  if (!isRecord(metadata) || !isRecord(metadata.selectionAiRun)) {
    return false
  }

  if (!surface) {
    return true
  }

  const selectionAiRun = metadata.selectionAiRun
  return (selectionAiRun.surface === surface || metadata.surface === surface)
    && isLocalToolSessionMetadata(metadata, surface)
}

export function isSelectionAiRunSession(
  session: unknown,
  surface?: SelectionAiSurface,
): boolean {
  if (!isRecord(session)) {
    return false
  }
  if (!surface && session.sessionKind === 'selection_ai') return true
  return isSelectionAiRunMetadata(session.metadata, surface)
}
