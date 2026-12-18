// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserReferences } from '@hongbaoshu/frontend-api/plugin'
import { insertComposerReference, updateComposerAnnotation, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'

/** Host-resolved source records enter a chosen draft as one atomic annotation update. */
export function applyBrowserComposerReferences(value: HbsBrowserReferences, destination: ComposerInsertionTarget, mode: 'attach' | 'update' = 'attach') {
  for (const source of value.quotes) {
    const quote = { ...source, sourceRole: 'user' as const, scope: 'selection' as const }
    if (quote.annotation) {
      const attachments = value.attachments.filter(file => file.annotationIds?.includes(quote.annotation!.id))
      if (mode === 'update') updateComposerAnnotation(quote, attachments)
      else insertComposerReference({ kind: 'annotation', quote, attachments, mode }, destination)
    } else if (mode === 'attach') insertComposerReference({ kind: 'quote', quote }, destination)
  }
  if (mode === 'attach') for (const attachment of value.attachments) {
    if (!attachment.annotationIds?.length) insertComposerReference({ kind: 'attachment', attachment }, destination)
  }
}
