// SPDX-License-Identifier: MPL-2.0
import { ExtensionOperationError, isExtensionRecord } from '../../services/extensions/extension-manifest'
import { documentRecord, documentString } from '../workspace/documents-request'

export function decodeAppCloseResult(raw: unknown, documentsBound: boolean) {
  const checkpoint = isExtensionRecord(raw) ? raw : {}
  const { pending } = checkpoint
  if (!documentsBound) {
    if (checkpoint.settled !== true || pending !== undefined && !(Array.isArray(pending) && pending.length === 0)) {
      throw new ExtensionOperationError('invalid_app_state', 'The plugin did not finish its close checkpoint.')
    }
    return []
  }
  if (!Array.isArray(pending)) throw new ExtensionOperationError('invalid_app_state', 'Invalid document exit checkpoint.')
  return pending.map(value => {
    const draft = documentRecord(value)
    if (typeof draft.markdown !== 'string') throw new ExtensionOperationError('invalid_app_state', 'Invalid document exit checkpoint.')
    return { documentId: documentString(draft.documentId), baseRevision: documentString(draft.baseRevision), markdown: draft.markdown }
  })
}
