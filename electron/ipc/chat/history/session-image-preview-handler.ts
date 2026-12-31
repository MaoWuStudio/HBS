// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { SESSION_IMAGE_PREVIEWS_CHANNEL, type SessionImagePreview } from '@shared/chat/rendererMessagePage'
import { getDb, onDatabaseClosing } from '../../../services/persistence/database/app-database'
import { describeSessionImageBatch, describeSessionImages, openSessionImage } from '../../../services/persistence/session-image-preview-reader'
import { issueSessionImagePreviewUrls } from '../../../services/workspace/media/session-image-preview-capability'

function isMessageList(value: unknown): value is string[] {
  if (!Array.isArray(value) || !value.length) return false
  for (const id of value) if (typeof id !== 'string' || !id.trim()) return false
  return true
}

export function registerSessionImagePreviewHandler(assertTrustedSender: (event: IpcMainInvokeEvent) => void) {
  type Owner = { database: ReturnType<typeof getDb>; controller: AbortController }
  const documents = new WeakMap<WebContents, Owner>()
  function ownerFor(sender: WebContents, database: Owner['database']) {
    const previous = documents.get(sender)
    if (previous?.database === database) return previous
    previous?.controller.abort()
    const controller = new AbortController()
    const owner = { controller, database }
    documents.set(sender, owner)
    const revoke = () => controller.abort()
    const stopObserving = onDatabaseClosing(database, revoke)
    sender.once('did-navigate', revoke)
    sender.once('destroyed', revoke)
    sender.once('render-process-gone', revoke)
    controller.signal.addEventListener('abort', () => {
      stopObserving()
      sender.removeListener('did-navigate', revoke)
      sender.removeListener('destroyed', revoke)
      sender.removeListener('render-process-gone', revoke)
      documents.delete(sender)
    }, { once: true })
    return owner
  }
  ipcMain.handle(SESSION_IMAGE_PREVIEWS_CHANNEL, async (event, request: unknown) => {
    assertTrustedSender(event)
    if (!request || typeof request !== 'object' || !('sessionId' in request)
      || typeof request.sessionId !== 'string' || !request.sessionId.trim()) throw new TypeError('invalid_session_image_request')
    const { sessionId } = request
    const batch = 'messageIds' in request
    const messageIds = batch ? request.messageIds : ['messageId' in request && request.messageId]
    if (!isMessageList(messageIds)) throw new TypeError('invalid_session_image_request')
    let toolCallId: string | undefined
    if (!batch && 'toolCallId' in request && request.toolCallId !== undefined) {
      if (typeof request.toolCallId !== 'string' || !request.toolCallId.trim()) {
        throw new TypeError('invalid_session_image_request')
      }
      toolCallId = request.toolCallId.trim()
    }
    const database = getDb()
    const owner = ownerFor(event.sender, database).controller.signal
    const isCurrent = () => !owner.aborted && database.open
    const groups = batch ? await describeSessionImageBatch(database, { sessionId, messageIds })
      : [await describeSessionImages(database, sessionId, messageIds[0]!, toolCallId)]
    if (!isCurrent()) return []
    const results = groups.map((descriptors, index): SessionImagePreview[] | null => {
      const messageId = messageIds[index]!
      const capabilityMessageId = toolCallId ? `${messageId}#call:${toolCallId}` : messageId
      return descriptors?.map(image => ({
        ...image,
        ...issueSessionImagePreviewUrls({
          sessionId, messageId: capabilityMessageId, digest: image.digest, owner, isCurrent,
          open: variant => (toolCallId
            ? openSessionImage(database, sessionId, messageId, image.digest, variant, toolCallId)
            : openSessionImage(database, sessionId, messageId, image.digest, variant)),
        }),
      })) ?? null
    })
    return batch ? results : results[0]
  })
}
