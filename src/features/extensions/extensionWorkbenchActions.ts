// SPDX-License-Identifier: MPL-2.0
import type { ExtensionAppDocument, ExtensionResult } from '@shared/extensions/extensionContracts'
import { useWorkbenchStore } from '@/store'
import { setCodeViewWrap } from '@/features/workbench/codeViewWrap'

const PURE_FRONTEND_ACTION_TYPES = new Set([
  'notify',
  'set-code-wrap',
  'focus-source',
  'sidebar-hold',
  'sidebar-release',
  'open-git',
])

/** Semantic shell operations; the plugin never receives a Store or preload handle. */
export async function performExtensionWorkbenchAction(
  document: ExtensionAppDocument,
  value: unknown,
  context: unknown,
  frame: HTMLIFrameElement | null,
  assertCurrent: () => void,
  openGit: (anchor?: { left: number; top: number; width: number; height: number }) => void,
  admitFromSnapshot?: () => ExtensionResult<null> | null,
) {
  if (!document.capabilities?.workbenchV1 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('extension_workbench_action_unavailable')
  const action = value as Record<string, unknown>
  const target = { extensionId: document.extensionId, appId: document.appId, documentUrl: document.url }
  const snapshotAdmission = PURE_FRONTEND_ACTION_TYPES.has(String(action.type)) ? admitFromSnapshot?.() ?? null : null
  if (snapshotAdmission) {
    assertCurrent()
    if (!snapshotAdmission.ok) return snapshotAdmission
  } else {
    const admitted = await window.workbench.extensionsReadAppState(target)
    assertCurrent()
    if (!admitted.ok) return admitted
  }
  const bound = document.workbenchContext
  if (!bound) throw new Error('extension_workbench_target_unavailable')
  const state = useWorkbenchStore.getState()
  if (action.type === 'notify' && typeof action.message === 'string' && ['info', 'warning', 'error', 'success'].includes(String(action.level))) {
    state.addToast({ message: action.message, type: action.level as 'info' | 'warning' | 'error' | 'success' })
  } else if (action.type === 'set-code-wrap' && typeof action.value === 'boolean') setCodeViewWrap(action.value)
  else if ((action.type === 'open-file' || action.type === 'focus-file') && typeof action.path === 'string' && document.capabilities.gitReviewV1) {
    const result = await window.workbench.extensionsWorkbenchRequest({ ...target, capability: 'gitReviewV1', request: { method: 'resolveFile', input: { path: action.path } } })
    assertCurrent()
    if (!result.ok) return result
    const resolved = result.value as { path: string; workspacePath: string }
    if (action.type === 'open-file') useWorkbenchStore.getState().openWorkbenchSurface('files', { path: resolved.path, workspacePath: resolved.workspacePath })
    else if (useWorkbenchStore.getState().currentSessionId === bound.sessionId) useWorkbenchStore.getState().setSessionFocus({ path: resolved.path, ...(typeof action.startLine === 'number' && Number.isSafeInteger(action.startLine) && action.startLine > 0 ? { startLine: action.startLine } : {}), source: 'diff' })
  } else if (action.type === 'focus-source' && typeof action.messageId === 'string' && context && typeof context === 'object' && 'editedFiles' in context && Array.isArray(context.editedFiles)
    && context.editedFiles.some(item => item && typeof item === 'object' && 'messageId' in item && item.messageId === action.messageId) && state.currentSessionId === bound.sessionId) {
    state.setWorkbenchPanelPlacement('docked')
    state.setChatMessageFocus({ messageId: action.messageId, source: 'diff' })
  } else if (action.type === 'branch-changed' && document.capabilities.gitReviewV1) {
    const result = await window.workbench.extensionsWorkbenchRequest({ ...target, capability: 'gitReviewV1', request: { method: 'read', input: {} } })
    assertCurrent()
    if (!result.ok) return result
    const branch = (result.value as { branch: string | null }).branch ?? ''
    const current = useWorkbenchStore.getState()
    current.setWorkspaces(current.workspaces.map(workspace => workspace.id === bound.workspaceId ? { ...workspace, branch } : workspace))
    if (current.currentWorkspace?.id === bound.workspaceId) current.setCurrentWorkspace({ ...current.currentWorkspace, branch })
  } else if (action.type === 'sidebar-hold' || action.type === 'sidebar-release' || action.type === 'open-git') {
    let anchor: { left: number; top: number; width: number; height: number } | undefined
    if (action.type === 'open-git' && frame && action.anchor && typeof action.anchor === 'object') {
      const input = action.anchor as Record<string, unknown>, rect = frame.getBoundingClientRect()
      if (['left', 'top', 'width', 'height'].every(key => typeof input[key] === 'number' && Number.isFinite(input[key]))) {
        const left = Math.max(0, Math.min(frame.clientWidth, Number(input.left))), top = Math.max(0, Math.min(frame.clientHeight, Number(input.top)))
        anchor = { left: rect.left + left, top: rect.top + top, width: Math.max(0, Math.min(frame.clientWidth - left, Number(input.width))), height: Math.max(0, Math.min(frame.clientHeight - top, Number(input.height))) }
      }
    }
    if (action.type === 'open-git') {
      if (!document.capabilities.gitReviewV1) throw new Error('extension_git_capability_unavailable')
      openGit(anchor)
    } else window.dispatchEvent(new CustomEvent('hbs:extension-workbench-action', { detail: { extensionId: document.extensionId, documentUrl: document.url, appId: document.appId, type: action.type, workspaceId: bound.workspaceId, sessionId: bound.sessionId } }))
  } else throw new Error('extension_workbench_action_unsupported')
  return { ok: true as const, value: null }
}
