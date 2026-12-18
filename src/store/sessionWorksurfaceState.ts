// SPDX-License-Identifier: MPL-2.0
import type {
  ChatMessageFocusState,
  DiffWorksurfaceState,
  FilesWorksurfaceState,
  RuntimeCommandEventSnapshot,
  SessionFocusState,
  WorkbenchState,
} from '@/app/workbenchStoreTypes'
import {
  deriveSessionDomainObjects,
  indexSessionDomainObjects,
  parseSessionDomainObjectGraphSnapshot,
  SESSION_DOMAIN_OBJECT_GRAPH_KEY,
  toSessionDomainObjectGraphSnapshot,
} from '@/features/sessions/sessionDomainObjects'
import {
  derivePreferredWorkbenchViewFromSnapshot,
  deriveSessionFocusFromSnapshot,
  deriveSessionObjectState,
  parseSessionObjectStateSnapshot,
  SESSION_OBJECT_STATE_KEY,
  toSessionObjectStateSnapshot,
} from '@/features/sessions/sessionObjectState'
import { deriveSessionObjects, type ToolResultPayloadCache } from '@/features/sessions/sessionObjects'
import type { ActiveView, SessionInfo } from '@shared/chat/workbenchMessageProtocol'

const sharedToolResultPayloadCache: ToolResultPayloadCache = new WeakMap()

export const PREFERRED_SESSION_FOCUS_KEY = 'preferredSessionFocus'
export const PREFERRED_CHAT_MESSAGE_FOCUS_KEY = 'preferredChatMessageFocus'

const PERSISTABLE_ACTIVE_VIEWS: ActiveView[] = [
  'chat',
  'plan',
  'diff',
  'files',
  'agent',
  'settings',
  'plugins',
  'trash',
]

function normalizePreferredSessionFocus(raw: unknown): Omit<SessionFocusState, 'updatedAt'> | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Record<string, unknown>
  const hasPath = typeof candidate.path === 'string'
  const hasTxnRef = typeof candidate.txnRef === 'string'
  const normalizedSource = candidate.source === 'chat'
    || candidate.source === 'files'
    || candidate.source === 'diff'
    || candidate.source === 'runtime'
    ? candidate.source
    : undefined

  if (!hasPath && !hasTxnRef && candidate.path !== null) {
    return null
  }

  return {
    path: hasPath ? candidate.path as string : null,
    ...(typeof candidate.startLine === 'number' ? { startLine: candidate.startLine } : {}),
    ...(typeof candidate.endLine === 'number' ? { endLine: candidate.endLine } : {}),
    ...(hasTxnRef ? { txnRef: candidate.txnRef as string } : {}),
    ...(normalizedSource ? { source: normalizedSource } : {}),
  }
}

function normalizePreferredChatMessageFocus(raw: unknown): Omit<ChatMessageFocusState, 'updatedAt'> | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Record<string, unknown>
  const hasMessageId = typeof candidate.messageId === 'string' && candidate.messageId.trim().length > 0
  const normalizedSource = candidate.source === 'timeline'
    || candidate.source === 'chat'
    || candidate.source === 'files'
    || candidate.source === 'diff'
    || candidate.source === 'runtime'
    ? candidate.source
    : undefined

  if (!hasMessageId) {
    return null
  }

  return {
    messageId: candidate.messageId as string,
    ...(typeof candidate.toolCallId === 'string' ? { toolCallId: candidate.toolCallId } : {}),
    ...(typeof candidate.runtimeTraceId === 'string' ? { runtimeTraceId: candidate.runtimeTraceId } : {}),
    ...(typeof candidate.label === 'string' ? { label: candidate.label } : {}),
    ...(normalizedSource ? { source: normalizedSource } : {}),
  }
}

function isPersistableActiveView(value: unknown): value is ActiveView {
  return typeof value === 'string' && PERSISTABLE_ACTIVE_VIEWS.includes(value as ActiveView)
}

export function buildSessionObjectStateMetadata(state: Pick<
  WorkbenchState,
  'messages'
>): Record<string, unknown> | null {
  const commandEvents: RuntimeCommandEventSnapshot[] = []

  const sessionObjects = deriveSessionObjects({
    messages: state.messages,
    commandEvents,
    toolResultPayloadCache: sharedToolResultPayloadCache,
    limits: {
      results: 16,
      runtime: 16,
    },
  })

  if (sessionObjects.length === 0) {
    return null
  }

  const domainObjects = deriveSessionDomainObjects({
    messages: state.messages,
    commandEvents,
    toolResultPayloadCache: sharedToolResultPayloadCache,
  })
  const domainIndex = indexSessionDomainObjects(domainObjects)
  const snapshot = toSessionObjectStateSnapshot(deriveSessionObjectState(sessionObjects), 6)
  const domainSnapshot = toSessionDomainObjectGraphSnapshot(domainObjects, domainIndex, 6)
  return {
    [SESSION_OBJECT_STATE_KEY]: snapshot,
    [SESSION_DOMAIN_OBJECT_GRAPH_KEY]: domainSnapshot,
  }
}

function deriveChatMessageFocusFromMetadata(metadata: unknown): ChatMessageFocusState {
  const preferredFocus = normalizePreferredChatMessageFocus(
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)[PREFERRED_CHAT_MESSAGE_FOCUS_KEY]
      : null,
  )
  if (preferredFocus) {
    return {
      messageId: preferredFocus.messageId,
      ...(preferredFocus.toolCallId ? { toolCallId: preferredFocus.toolCallId } : {}),
      ...(preferredFocus.label ? { label: preferredFocus.label } : {}),
      ...(preferredFocus.source ? { source: preferredFocus.source } : {}),
      updatedAt: Date.now(),
    }
  }

  const domainSnapshot = parseSessionDomainObjectGraphSnapshot(
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)[SESSION_DOMAIN_OBJECT_GRAPH_KEY]
      : null,
  )
  const anchor = domainSnapshot?.preferredAnchor
  if (!anchor?.sourceMessageId) {
    return {
      messageId: null,
    }
  }

  const task = anchor.taskId
    ? domainSnapshot?.tasks.find((item) => item.id === anchor.taskId)
    : undefined

  return {
    messageId: anchor.sourceMessageId,
    ...(anchor.sourceToolCallId ? { toolCallId: anchor.sourceToolCallId } : {}),
    label: task?.title ?? anchor.path ?? '恢复对象',
    source: 'chat',
    updatedAt: Date.now(),
  }
}

function deriveSessionFocusFromMetadata(metadata: unknown): SessionFocusState {
  const preferredFocus = normalizePreferredSessionFocus(
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)[PREFERRED_SESSION_FOCUS_KEY]
      : null,
  )
  if (preferredFocus) {
    return {
      path: preferredFocus.path,
      ...(preferredFocus.txnRef ? { txnRef: preferredFocus.txnRef } : {}),
      ...(typeof preferredFocus.startLine === 'number' ? { startLine: preferredFocus.startLine } : {}),
      ...(typeof preferredFocus.endLine === 'number' ? { endLine: preferredFocus.endLine } : {}),
      ...(typeof preferredFocus.source === 'string' ? { source: preferredFocus.source } : {}),
      updatedAt: Date.now(),
    }
  }

  const snapshot = parseSessionObjectStateSnapshot(
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)[SESSION_OBJECT_STATE_KEY]
      : null,
  )
  const focus = deriveSessionFocusFromSnapshot(snapshot)
  if (!focus) {
    return {
      path: null,
    }
  }

  return {
    path: focus.path,
    ...(focus.txnRef ? { txnRef: focus.txnRef } : {}),
    ...(typeof focus.startLine === 'number' ? { startLine: focus.startLine } : {}),
    ...(typeof focus.endLine === 'number' ? { endLine: focus.endLine } : {}),
    source: 'chat',
    updatedAt: Date.now(),
  }
}

function deriveActiveViewFromMetadata(metadata: unknown): ActiveView {
  if (metadata && typeof metadata === 'object') {
    const preferredView = (metadata as Record<string, unknown>).preferredActiveView
    if (isPersistableActiveView(preferredView)) {
      return preferredView
    }
  }
  const snapshot = parseSessionObjectStateSnapshot(
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)[SESSION_OBJECT_STATE_KEY]
      : null,
  )
  const preferred = derivePreferredWorkbenchViewFromSnapshot(snapshot)
  switch (preferred) {
    case 'files':
      return 'files'
    case 'diff':
      return 'diff'
    default:
      return 'chat'
  }
}

function deriveRecoveredFilesSource(source?: SessionFocusState['source']): FilesWorksurfaceState['source'] {
  if (source === 'runtime' || source === 'files' || source === 'documents' || source === 'diff' || source === 'chat') {
    return source
  }
  return 'chat'
}

function deriveRecoveredDiffSource(source?: SessionFocusState['source']): DiffWorksurfaceState['source'] {
  if (source === 'runtime') {
    return 'runtime'
  }
  if (source === 'files' || source === 'diff') {
    return 'files'
  }
  return 'chat'
}

export function deriveRecoveredWorksurfaceState(
  metadata: unknown,
): Pick<WorkbenchState, 'sessionFocus' | 'chatMessageFocus' | 'filesWorksurface' | 'diffWorksurface' | 'activeView'> {
  const activeView = deriveActiveViewFromMetadata(metadata)
  const sessionFocus = deriveSessionFocusFromMetadata(metadata)
  const chatMessageFocus = deriveChatMessageFocusFromMetadata(metadata)
  const restoredAt = Date.now()

  return {
    activeView,
    sessionFocus,
    chatMessageFocus,
    filesWorksurface: activeView === 'files' && sessionFocus.path
      ? {
          selectedPath: sessionFocus.path,
          source: deriveRecoveredFilesSource(sessionFocus.source),
          openedAt: restoredAt,
          ...(typeof sessionFocus.startLine === 'number' ? { startLine: sessionFocus.startLine } : {}),
          ...(typeof sessionFocus.endLine === 'number' ? { endLine: sessionFocus.endLine } : {}),
        }
      : {
          selectedPath: null,
        },
    diffWorksurface: activeView === 'diff' && sessionFocus.path
      ? {
          selectedPath: sessionFocus.path,
          source: deriveRecoveredDiffSource(sessionFocus.source),
          openedAt: restoredAt,
          ...(typeof sessionFocus.startLine === 'number' ? { startLine: sessionFocus.startLine } : {}),
          ...(typeof sessionFocus.endLine === 'number' ? { endLine: sessionFocus.endLine } : {}),
        }
      : {
          selectedPath: null,
        },
  }
}
