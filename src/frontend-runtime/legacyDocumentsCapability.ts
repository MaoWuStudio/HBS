// SPDX-License-Identifier: MPL-2.0
import type { HbsDocumentsCapabilityV1, HbsDocumentsMethod, HbsDocumentsMethods, HbsDocumentsResult } from '@hongbaoshu/frontend-api/experimental'
import type { DocumentsApi, DocumentsModelSelection } from '@shared/documents/documentsApi'
import { translateActiveUiText } from '@/i18n/I18nProvider'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'

export function resolveDocumentsModelSelection(modelId?: string): DocumentsModelSelection {
  const state = useWorkbenchStore.getState()
  const model = resolveSelectedModelOption(state.availableModels, modelId ?? state.selectedModel, state.selectedBackendType)
  if (modelId && model?.id !== modelId) throw new Error(translateActiveUiText('模型选择已改变，请重新选择。'))
  return { backendType: state.selectedBackendType, apiProvider: model?.providerId, model: model?.modelId, thinkingTier: state.thinkingTier }
}

export function createLegacyDocumentsCapability(api: DocumentsApi): HbsDocumentsCapabilityV1 {
  return {
    prepare: async input => {
      try { return await api.documentsPrepare({ ...input, selection: resolveDocumentsModelSelection(input.modelId) }) }
      catch (error) { return { ok: false, error: { code: 'unavailable', message: String(error) } } }
    },
    request: <M extends HbsDocumentsMethod>(bindingId: string, method: M, input: HbsDocumentsMethods[M]['input']) =>
      api.documentsRequest({ bindingId, request: { method, input }, ...(method === 'editing.propose' ? { selection: resolveDocumentsModelSelection() } : {}) }) as Promise<HbsDocumentsResult<HbsDocumentsMethods[M]['output']>>,
    release: bindingId => api.documentsRelease({ bindingId }),
    subscribe: listener => api.onDocumentsChanged(listener),
  }
}
