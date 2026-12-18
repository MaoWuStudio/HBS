// SPDX-License-Identifier: MPL-2.0
import { CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES, CHAT_USER_TURN_FILE_MAX_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MAX_COUNT, RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES } from '@shared/runtime/context/runtimePromptImage'

/** Validate the complete next draft before publishing any attachment changes. */
export function fitsComposerAttachmentBudget(attachments: readonly { type: 'image' | 'file'; size: number; storedFile?: ChatStoredFile }[]): boolean {
  const images = attachments.filter(item => item.type === 'image')
  const inline = attachments.filter(item => !item.storedFile)
  return inline.every(item => item.size <= (item.type === 'image' ? RUNTIME_PROMPT_IMAGE_MAX_BYTES : CHAT_USER_TURN_FILE_MAX_BYTES))
    && inline.reduce((sum, item) => sum + item.size, 0) <= CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES
    && images.length <= RUNTIME_PROMPT_IMAGE_MAX_COUNT
    && images.reduce((sum, item) => sum + item.size, 0) <= RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES
}
