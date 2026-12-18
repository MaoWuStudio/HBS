// SPDX-License-Identifier: MPL-2.0
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { verifyChatStoredFile } from './chat-stored-file'
import { readSessionFileAttachment, type SessionFileAttachmentCache } from './database/session-file-attachments'

export function readChatAttachmentPreviewTarget(source: ChatAttachmentPreviewSource, cache?: SessionFileAttachmentCache) {
  if ('draftStoredFile' in source) {
    verifyChatStoredFile(source.draftStoredFile)
    return {
      name: source.name,
      content: '',
      storedFile: source.draftStoredFile,
      ...(source.mimeType ? { mimeType: source.mimeType } : {}),
    }
  }
  if ('draftInlineContent' in source) {
    return {
      name: source.name,
      content: source.draftInlineContent,
      storedFile: undefined as ChatStoredFile | undefined,
      ...(source.mimeType ? { mimeType: source.mimeType } : {}),
    }
  }
  return readSessionFileAttachment(source.sessionId, source, cache)
}
