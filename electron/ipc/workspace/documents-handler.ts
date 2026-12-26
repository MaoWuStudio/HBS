// SPDX-License-Identifier: MPL-2.0
import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import type { HbsDocumentsResult } from '@hongbaoshu/frontend-api/experimental'
import { DOCUMENTS_CHANNELS } from '@shared/documents/documentsApi'
import { SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION } from '@shared/selection-ai/selectionAiPersistedRun'
import { getDb } from '../../services/persistence/database/app-database'
import { WorkspaceRegistryService } from '../../services/workspace/registry/workspace-registry-service'
import { DocumentsEditingService, DocumentsError, type DocumentsAiPort } from '../../services/workspace/documents/documents-editing-service'
import { documentRecord, documentString, decodeDocumentsRequest, decodeDocumentsModelSelection } from './documents-request'
import { DocumentsWorkspaceFiles } from '../../services/workspace/documents/documents-workspace-files'
import { issueMainOwnedWorkspaceContext, resolveMainOwnedRegisteredWorkspace } from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { assertHostPinnedMainFrame, isHostPinnedAppUrl, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { normalizeFilesystemPathForComparison } from '../../services/sandbox/filesystem/filesystem-path-normalization'
import { loadPersistedSelectionAiCoordinator } from '../chat/providers/chat-proxy-handler'
import { getMainTranslator } from '../../i18n/main-locale'

export function createDocumentsAiPort(loadCoordinator: () => Promise<import('../../services/chat/selection-ai/selection-ai-persisted-run-coordinator').SelectionAiPersistedRunCoordinator> = loadPersistedSelectionAiCoordinator): DocumentsAiPort { return {
  async generate(input) {
    // Public model handles stay opaque; the trusted frontend adapter resolves
    // the selected route before Host binds it to this workspace instance.
    const selection = input.selection
    if (selection?.backendType !== 'native_agent' || !selection.apiProvider) throw new DocumentsError('unsupported', '请先选择可用于文档 AI 修改的模型。')
    const coordinator = await loadCoordinator()
    const identity = coordinator.reserve()
    if (!identity) throw new DocumentsError('unavailable', 'AI 运行暂不可用。')
    const cancel = () => coordinator.cancel({ schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: identity.requestId, executionSessionId: identity.newSessionId, runId: input.runId })
    const pending = coordinator.complete({ ...identity, runId: input.runId, surface: 'documents', outputMode: 'replacement',
      routeRequest: { backendType: 'native_agent', apiProvider: selection.apiProvider, model: selection.model, thinkingTier: selection.thinkingTier },
      selection: { text: input.quote, blockIds: [] }, modelInput: { userPrompt: input.instruction },
      context: { kind: 'documents', documentPath: input.path, documentTitle: input.title } })
    input.signal.addEventListener('abort', cancel, { once: true }); if (input.signal.aborted) cancel()
    try {
      const result = await pending
      if (result.status === 'cancelled') throw new DocumentsError('cancelled', 'AI 修改已取消。')
      if (result.status !== 'completed') throw new DocumentsError('unavailable', result.errorMessage)
      return result.normalizedResultText
    } finally { input.signal.removeEventListener('abort', cancel) }
  },
} }
let current: { db: ReturnType<typeof getDb>; service: DocumentsEditingService } | undefined
export function getDocumentsEditingService(): DocumentsEditingService {
  const db = getDb()
  if (!current || current.db !== db) current = { db, service: new DocumentsEditingService(db, createDocumentsAiPort(), async name => {
    const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/[. ]+$/u, '')
    const selected = await dialog.showSaveDialog({ title: getMainTranslator()('electronUi.dialogSaveDocAnnotationAttachment'), defaultPath: safe || 'attachment', properties: ['showOverwriteConfirmation', 'createDirectory'] })
    return selected.canceled ? null : selected.filePath ?? null
  }) }
  return current.service
}
export async function documentsResult<T>(operation: () => Promise<T> | T): Promise<HbsDocumentsResult<T>> {
  try { return { ok: true, value: await operation() } }
  catch (error) {
    if (error instanceof DocumentsError) return { ok: false, error: { code: error.code, message: error.message } }
    console.error('[Documents]', error)
    return { ok: false, error: { code: 'unavailable', message: '文档操作未完成，现有内容与草稿已保留。' } }
  }
}
export function registerDocumentsHandlers(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation,
  service: DocumentsEditingService = getDocumentsEditingService()): void {
  const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison })
  app.once('will-quit', () => service.dispose())
  const dependencies = { loadWorkspaces: () => registry.loadWorkspaces() }
  ipcMain.handle(DOCUMENTS_CHANNELS.prepare, (event, value: unknown) => documentsResult(() => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const input = documentRecord(value)
    if (input.access !== 'read' && input.access !== 'read-write' || input.modelId !== undefined && typeof input.modelId !== 'string') throw new DocumentsError('invalid_input', '文档工作区参数无效。')
    const selection = decodeDocumentsModelSelection(input.selection)
    const workspace = resolveMainOwnedRegisteredWorkspace(dependencies, { workspaceId: documentString(input.workspaceId) })
    const context = issueMainOwnedWorkspaceContext(dependencies, { workspaceId: workspace.id, accessMode: input.access === 'read-write' ? 'workspace-write' : 'read-only' })
    return service.prepare({ files: new DocumentsWorkspaceFiles(workspace.id, workspace.path, context), holder: `frontend:${event.sender.id}`,
      workspaceName: workspace.name, access: input.access, selection, ...(typeof input.modelId === 'string' ? { modelId: input.modelId } : {}) })
  }))
  ipcMain.handle(DOCUMENTS_CHANNELS.request, (event, value: unknown) => documentsResult(() => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const input = documentRecord(value)
    return service.request(documentString(input.bindingId), `frontend:${event.sender.id}`, decodeDocumentsRequest(input.request), decodeDocumentsModelSelection(input.selection))
  }))
  ipcMain.handle(DOCUMENTS_CHANNELS.release, (event, value: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const input = documentRecord(value)
    return service.close(documentString(input.bindingId), `frontend:${event.sender.id}`)
  })
  service.subscribe(event => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) win.webContents.send(DOCUMENTS_CHANNELS.changed, event)
  })
}
