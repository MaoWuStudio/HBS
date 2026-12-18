// SPDX-License-Identifier: MPL-2.0
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { HbsDocumentsMethods } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'

/** Resolve stable provenance at click time; stale captured paths are never authoritative. */
export async function openDocumentReferenceSource(source: ChatAttachmentSource): Promise<void> {
  const document = source.document
  if (!document) return
  let bindingId: string | undefined
  try {
    const prepared = await window.workbench.documentsPrepare({ workspaceId: document.workspaceId, access: 'read' })
    if (!prepared.ok) throw new Error(prepared.error.message)
    bindingId = prepared.value.bindingId
    const result = await window.workbench.documentsRequest({ bindingId, request: { method: 'references.resolve', input: { referenceId: document.referenceId } } })
    if (!result.ok) throw new Error(result.error.message)
    const resolved = result.value as HbsDocumentsMethods['references.resolve']['output']
    if (!resolved.entry || resolved.status === 'unavailable' || resolved.reference.documentId !== document.documentId) throw new Error('来源文档当前不可用，引用原文仍保留。')
    const installed = await window.workbench.extensionsList()
    const provider = installed.ok ? installed.value.extensions.filter(item => item.enabled).flatMap(extension => extension.contributes.apps
      .filter(app => app.placement === 'workspace' && app.capabilities?.documentsV1).map(app => ({ extensionId: extension.id, appId: app.id })))[0] : undefined
    if (provider) window.dispatchEvent(new CustomEvent('hbs:document-navigation', { detail: { ...provider, workspaceId: document.workspaceId, documentId: document.documentId, referenceId: document.referenceId } }))
    else useWorkbenchStore.getState().openWorkbenchSurface('files', { path: resolved.entry.path, workspacePath: resolved.reference.source.workspacePath })
  } catch (error) { useWorkbenchStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
  finally { if (bindingId) await window.workbench.documentsRelease({ bindingId }).catch(() => undefined) }
}
