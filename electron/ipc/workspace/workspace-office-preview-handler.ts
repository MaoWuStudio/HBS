// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { IpcMainInvokeEvent } from 'electron'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { WORKBOOK_PREVIEW_OPEN_CHANNEL, WORKBOOK_PREVIEW_CLOSE_CHANNEL, CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, WORKSPACE_OFFICE_PREVIEW_CHANNEL, readChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { ATTACHMENT_OFFICE_LAYOUT_CHANNEL, WORKSPACE_OFFICE_LAYOUT_CHANNEL } from '@shared/workspace/officeLayoutPreview'
import { resolvePathWithinToolExecutionContext } from '../../services/sandbox/execution-context/tool-execution-context'
import { OfficeWorkbookPreview, readChatAttachmentOfficePreview, readOfficeFilePreviewAuthorized, readOfficePreviewOptions } from '../../services/workspace/files/office-file-preview'
import { getOfficeLayoutPreviewService, readOfficeLayoutOptions } from '../../services/workspace/files/office-layout-preview'

interface OfficeInvocation {
  record: Record<string, unknown>
  context: ToolExecutionContext
}

function attachmentRequest(payload: unknown) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !['source', 'options'].includes(key))) throw new TypeError('附件预览请求无效。')
  const request = payload as Record<string, unknown>
  return { identity: readChatAttachmentPreviewSource(request.source), options: request.options }
}
interface OfficePreviewHandlerHost {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  withWorkspace<Result>(payload: unknown, mode: 'read-only' | 'workspace-write', keys: readonly string[], operation: (input: OfficeInvocation) => Result): Promise<Awaited<Result>>
}

export function registerWorkspaceOfficePreviewHandlers(host: OfficePreviewHandlerHost) {
  const workbooks = new Map<string, { sender: IpcMainInvokeEvent['sender']; workbook: OfficeWorkbookPreview; close: () => void }>()
  host.handle(WORKBOOK_PREVIEW_OPEN_CHANNEL, ({ sender }) => {
    const id = randomUUID()
    const workbook = new OfficeWorkbookPreview()
    const close = () => {
      workbooks.delete(id)
      workbook.close()
      sender.removeListener('destroyed', close)
      sender.removeListener('render-process-gone', close)
      sender.removeListener('did-start-navigation', navigate)
    }
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (details.isMainFrame && !details.isSameDocument) close()
    }
    workbooks.set(id, { sender, workbook, close })
    sender.once('destroyed', close)
    sender.once('render-process-gone', close)
    sender.on('did-start-navigation', navigate)
    return id
  })
  host.handle(WORKBOOK_PREVIEW_CLOSE_CHANNEL, ({ sender }, id) => {
    const entry = typeof id === 'string' ? workbooks.get(id) : undefined
    if (entry?.sender === sender) entry.close()
  })
  const workbookFor = (event: IpcMainInvokeEvent, id?: string) => {
    if (id === undefined) return undefined
    const entry = workbooks.get(id)
    if (!entry || entry.sender !== event.sender) throw new Error('表格预览已关闭。')
    return entry.workbook
  }
  const pending = new Map<string, AbortController>()
  const owner = (event: IpcMainInvokeEvent) => String(event.sender.id)
  const preview = async <T>(event: IpcMainInvokeEvent, options: { requestId: string }, read: (signal: AbortSignal) => Promise<T>) => {
    const key = `${owner(event)}\n${options.requestId}`
    if (pending.has(key)) throw new Error('此文档预览请求正在进行中。')
    const controller = new AbortController()
    pending.set(key, controller)
    const cancel = () => controller.abort()
    event.sender.once?.('destroyed', cancel)
    try {
      return await read(controller.signal)
    } finally {
      if (pending.get(key) === controller) pending.delete(key)
      event.sender.removeListener?.('destroyed', cancel)
    }
  }
  host.handle(WORKSPACE_OFFICE_PREVIEW_CHANNEL, (event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'options', 'context'], async ({ record, context }) => {
    if (typeof record.relativePath !== 'string' || !record.relativePath.trim()) throw new TypeError('请选择要预览的文件。')
    const options = readOfficePreviewOptions(record.options)
    const target = resolvePathWithinToolExecutionContext(context, record.relativePath, 'read')
    return preview(event, options, signal => readOfficeFilePreviewAuthorized({ context, target, options, signal, workbook: workbookFor(event, options.workbookId) }))
  }))
  host.handle(CHAT_ATTACHMENT_OFFICE_PREVIEW_CHANNEL, (event, payload) => {
    const { identity, ...request } = attachmentRequest(payload)
    const options = readOfficePreviewOptions(request.options)
    return preview(event, options, signal => readChatAttachmentOfficePreview(identity, options, signal, workbookFor(event, options.workbookId)))
  })
  host.handle(WORKSPACE_OFFICE_LAYOUT_CHANNEL, (event, payload) => host.withWorkspace(payload, 'read-only', ['folderPath', 'relativePath', 'options', 'context'], async ({ record, context }) => {
    if (typeof record.relativePath !== 'string' || !record.relativePath.trim()) throw new TypeError('请选择要预览的文件。')
    const options = readOfficeLayoutOptions(record.options)
    const target = resolvePathWithinToolExecutionContext(context, record.relativePath, 'read')
    return preview(event, options, signal => getOfficeLayoutPreviewService().workspace({ context, target, options, signal }))
  }))
  host.handle(ATTACHMENT_OFFICE_LAYOUT_CHANNEL, (event, payload) => {
    const { identity, ...request } = attachmentRequest(payload)
    const options = readOfficeLayoutOptions(request.options)
    return preview(event, options, signal => getOfficeLayoutPreviewService().attachment(identity, options, signal))
  })
  host.handle(WORKSPACE_OFFICE_PREVIEW_CANCEL_CHANNEL, (event, payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some((key) => key !== 'requestId')) throw new TypeError('Invalid Office preview cancellation.')
    const requestId = (payload as Record<string, unknown>).requestId
    if (typeof requestId !== 'string') throw new TypeError('Invalid Office preview cancellation identity.')
    pending.get(`${owner(event)}\n${requestId}`)?.abort()
  })
}
