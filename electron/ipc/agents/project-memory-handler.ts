// SPDX-License-Identifier: MPL-2.0
import type { IpcMainInvokeEvent } from 'electron'
import { PROJECT_MEMORY_CHANNELS, type ProjectMemoryFileActionKind } from '@shared/workspace/projectMemory'
import {
  createProjectMemory,
  performProjectMemoryFileAction,
  readProjectMemoryDocument,
  readProjectMemoryStatus,
  setProjectMemoryEnabled,
  writeProjectMemoryDocument,
} from '../../services/workspace/project-memory'

const VALID_FILE_ACTIONS = new Set<ProjectMemoryFileActionKind>([
  'open-default',
  'reveal',
  'open-folder',
  'open-editor',
  'open-with',
])

function request(value: unknown, keys: readonly string[]): Record<string, unknown> & { workspaceId: string; sessionId?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('project_memory_request_invalid')
  const row = value as Record<string, unknown>
  if (Object.keys(row).some(key => row[key] !== undefined && !keys.includes(key)) || typeof row.workspaceId !== 'string' || !row.workspaceId.trim()
      || row.sessionId != null && (typeof row.sessionId !== 'string' || !row.sessionId.trim() || /[\u0000-\u001f\u007f]/u.test(row.sessionId))) {
    throw new Error('project_memory_request_invalid')
  }
  return { ...row, workspaceId: row.workspaceId, ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : { sessionId: undefined }) }
}

export function registerProjectMemoryHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
}) {
  host.handle(PROJECT_MEMORY_CHANNELS.read, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId'])
    return readProjectMemoryStatus(row.workspaceId, row.sessionId)
  })
  host.handle(PROJECT_MEMORY_CHANNELS.setEnabled, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId', 'enabled'])
    if (typeof row.enabled !== 'boolean') throw new Error('project_memory_enabled_invalid')
    return setProjectMemoryEnabled(row.workspaceId, row.enabled, row.sessionId)
  })
  host.handle(PROJECT_MEMORY_CHANNELS.create, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId'])
    return createProjectMemory(row.workspaceId, row.sessionId)
  })
  host.handle(PROJECT_MEMORY_CHANNELS.readDocument, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId'])
    return readProjectMemoryDocument(row.workspaceId, row.sessionId)
  })
  host.handle(PROJECT_MEMORY_CHANNELS.writeDocument, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId', 'content', 'expectedSourceVersion'])
    if (typeof row.content !== 'string') throw new Error('project_memory_content_invalid')
    if (row.expectedSourceVersion !== null && typeof row.expectedSourceVersion !== 'string') {
      throw new Error('project_memory_version_invalid')
    }
    return writeProjectMemoryDocument({
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      content: row.content,
      expectedSourceVersion: row.expectedSourceVersion,
    })
  })
  host.handle(PROJECT_MEMORY_CHANNELS.fileAction, (_event, value) => {
    const row = request(value, ['workspaceId', 'sessionId', 'action'])
    if (typeof row.action !== 'string' || !VALID_FILE_ACTIONS.has(row.action as ProjectMemoryFileActionKind)) {
      throw new Error('project_memory_action_invalid')
    }
    return performProjectMemoryFileAction({
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      action: row.action as ProjectMemoryFileActionKind,
    })
  })
}
