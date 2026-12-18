// SPDX-License-Identifier: MPL-2.0
export const DIAGNOSTIC_CHANNELS = {
  export: 'diagnostics:export',
  renderer: 'diagnostics:renderer',
} as const

export type DiagnosticTarget =
  | { kind: 'recent' }
  | { kind: 'turn'; sessionId?: string; messageId?: string; httpStatus?: number }
  | { kind: 'tool'; sessionId?: string; callId: string; transcriptKey?: string; modelTurn?: number; tool: string }

export type DiagnosticExportResult = 'saved' | 'cancelled' | 'failed'

const boundaries = new Set([
  'root', 'workbench', 'chat-composer', 'chat-header-actions', 'chat-messages', 'message-block', 'chat-sidebar',
  'chat-surface', 'main-surface', 'side-chat-composer', 'side-chat-messages', 'workbench-dock', 'activity-bar',
  'canvas-pip-composer', 'canvas-pip-messages', 'studio-project-dock', 'studio-surface', 'studio-file-overlays',
  'surface', 'expanded-surface', 'file-overlays', 'quick-open',
])

/** Dynamic boundary suffixes can be message or surface identifiers. */
export function diagnosticBoundary(value: unknown) {
  const key = typeof value === 'string' ? value.split(':', 1)[0] : undefined
  return key && boundaries.has(key) ? key : undefined
}

export interface RendererFault {
  source: 'boundary' | 'error' | 'rejection'
  boundary?: string
  name: string
  line?: number
  column?: number
}
