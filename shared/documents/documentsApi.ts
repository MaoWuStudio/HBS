// SPDX-License-Identifier: MPL-2.0
import type { HbsDocumentsBinding, HbsDocumentsChange, HbsDocumentsResponse, HbsDocumentsResult } from '@hongbaoshu/frontend-api/experimental'
import type { ReasoningTier } from '../runtime/reasoningRuntime'
export interface DocumentsModelSelection { readonly backendType: string; readonly apiProvider?: string; readonly model?: string; readonly thinkingTier: ReasoningTier }
export const DOCUMENTS_CHANNELS = {
  prepare: 'documents:prepare', request: 'documents:request', release: 'documents:release', changed: 'documents:changed',
} as const
export interface DocumentsApi {
  documentsPrepare(input: { workspaceId: string; access: 'read' | 'read-write'; modelId?: string; selection?: DocumentsModelSelection }): Promise<HbsDocumentsResult<HbsDocumentsBinding>>
  documentsRequest(input: { bindingId: string; request: unknown; selection?: DocumentsModelSelection }): Promise<HbsDocumentsResult<HbsDocumentsResponse>>
  documentsRelease(input: { bindingId: string }): Promise<void>
  onDocumentsChanged(listener: (event: HbsDocumentsChange) => void): () => void
}
