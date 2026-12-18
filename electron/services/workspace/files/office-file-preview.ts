// SPDX-License-Identifier: MPL-2.0
import { Worker } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ToolExecutionContext, ResolvedToolExecutionPath } from '@shared/tools/toolExecutionContext'
import type { OfficeDocumentNode, OfficeDocumentTag, WorkspaceOfficePreview, WorkspaceOfficePreviewData, WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import { officePreviewKind, type ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { withCheckedHostReadableFileAsync } from '../../sandbox/filesystem/host-authorized-file-read'
import { SessionFileAttachmentCache } from '../../persistence/database/session-file-attachments'
import { readChatAttachmentPreviewTarget } from '../../persistence/chat-attachment-preview-target'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { openChatStoredFile, readChatAttachmentBytes, verifyChatStoredFile } from '../../persistence/chat-stored-file'
import { resolveOfficePreviewDependencies } from './office-preview-dependencies.cjs'
import officeWorkerSource from './office-preview-worker.cjs?raw'
import textDecoderSource from './workspace-text-decoder.cjs?raw'

// Embed the same application-owned decoder used by ordinary text reads. It
// runs in the existing worker; no code is loaded from the document's path.
const workerSource = `module.exports = ((module) => {\n${textDecoderSource}\nreturn module.exports\n})({ exports: {} });\n${officeWorkerSource}`

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid Office preview data.')
  return value as Record<string, unknown>
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Invalid Office preview text.')
  return value
}
function integer(value: unknown, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) throw new TypeError('Invalid Office preview coordinate.')
  return Number(value)
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Invalid Office preview list.')
  return value
}

export function readOfficePreviewOptions(value: unknown): WorkspaceOfficePreviewOptions {
  const input = record(value)
  if (Object.keys(input).some((key) => !['requestId', 'mode', 'sheetIndex', 'rowOffset', 'rowLimit', 'columnOffset', 'columnLimit', 'range', 'expectedRevision', 'workbookId'].includes(key))) throw new TypeError('Unknown Office preview option.')
  const requestId = text(input.requestId)
  if (!requestId.trim() || /[\0\r\n]/u.test(requestId)) throw new TypeError('Invalid Office preview request identity.')
  if (input.mode !== undefined && input.mode !== 'preview' && input.mode !== 'text' && input.mode !== 'docx') throw new TypeError('文档预览方式无效。')
  const options: WorkspaceOfficePreviewOptions = { requestId, ...(input.mode === undefined ? {} : { mode: input.mode }) }
  if (input.workbookId !== undefined) options.workbookId = text(input.workbookId)
  if (input.expectedRevision !== undefined) options.expectedRevision = text(input.expectedRevision)
  for (const key of ['sheetIndex', 'rowOffset', 'columnOffset'] as const) if (input[key] !== undefined) options[key] = integer(input[key])
  for (const key of ['rowLimit', 'columnLimit'] as const) if (input[key] !== undefined) options[key] = integer(input[key], 1)
  if (input.range !== undefined) {
    const range = record(input.range)
    if (Object.keys(range).some((key) => !['startRow', 'startColumn', 'endRow', 'endColumn'].includes(key))) throw new TypeError('Unknown Office selection coordinate.')
    options.range = { startRow: integer(range.startRow), startColumn: integer(range.startColumn), endRow: integer(range.endRow), endColumn: integer(range.endColumn) }
    if (options.range.endRow < options.range.startRow || options.range.endColumn < options.range.startColumn) throw new TypeError('Invalid Office selection range.')
  }
  return options
}

const documentTags = new Set<OfficeDocumentTag>(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'u', 's', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'br', 'hr', 'blockquote', 'span', 'sub', 'sup', 'img', 'a'])

function documentNode(value: unknown): OfficeDocumentNode {
  const node = record(value)
  if (node.type === 'text') return { type: 'text', text: text(node.text) }
  const tag = text(node.tag) as OfficeDocumentTag
  if (node.type !== 'element' || !documentTags.has(tag)) throw new TypeError('Invalid Office document element.')
  const href = node.href === undefined ? undefined : text(node.href)
  if (href !== undefined) {
    const url = new URL(href)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('Invalid Office document link.')
  }
  const src = node.src === undefined ? undefined : text(node.src)
  if (src !== undefined && !/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/]+={0,2}$/iu.test(src)) throw new TypeError('Invalid Office image source.')
  return {
    type: 'element', tag, children: list(node.children).map(documentNode),
    ...(href === undefined ? {} : { href }), ...(src === undefined ? {} : { src }),
    ...(node.alt === undefined ? {} : { alt: text(node.alt) }),
    ...(node.columnSpan === undefined ? {} : { columnSpan: integer(node.columnSpan, 1) }),
    ...(node.rowSpan === undefined ? {} : { rowSpan: integer(node.rowSpan, 1) }),
  }
}

function previewResult(value: unknown): WorkspaceOfficePreviewData {
  const result = record(value)
  if (result.kind === 'text') return { kind: 'text', text: text(result.text), ...(result.selectionLabel === undefined ? {} : { selectionLabel: text(result.selectionLabel) }) }
  if (result.kind === 'document') return { kind: 'document', text: text(result.text), nodes: list(result.nodes).map(documentNode), warnings: list(result.warnings).map(text) }
  if (result.kind === 'slides') {
    if (typeof result.aspectRatio !== 'number' || !Number.isFinite(result.aspectRatio) || result.aspectRatio <= 0) throw new TypeError('Invalid presentation dimensions.')
    return { kind: 'slides', aspectRatio: result.aspectRatio, slides: list(result.slides).map((value) => { const slide = record(value); return { index: integer(slide.index), title: text(slide.title), paragraphs: list(slide.paragraphs).map(text) } }) }
  }
  if (result.kind !== 'sheet') throw new TypeError('Unknown Office preview format.')
  return {
    kind: 'sheet', sheetIndex: integer(result.sheetIndex), rowOffset: integer(result.rowOffset), columnOffset: integer(result.columnOffset), rowCount: integer(result.rowCount), columnCount: integer(result.columnCount),
    sheets: list(result.sheets).map((value) => { const sheet = record(value); return { index: integer(sheet.index), name: text(sheet.name), rowCount: integer(sheet.rowCount), columnCount: integer(sheet.columnCount) } }),
    cells: list(result.cells).map((value) => { const cell = record(value); if (typeof cell.numeric !== 'boolean') throw new TypeError('Invalid Office cell type.'); return { row: integer(cell.row), column: integer(cell.column), address: text(cell.address), text: text(cell.text), numeric: cell.numeric, ...(cell.formula === undefined ? {} : { formula: text(cell.formula) }) } }),
  }
}

function cancelled(): Error { const error = new Error('已取消文档预览。'); error.name = 'AbortError'; return error }

// A preview owns one parsed workbook. Overlapping reads get an independent
// worker so cancelling one request cannot interrupt another.
export class OfficeWorkbookPreview {
  readonly historyFiles = new SessionFileAttachmentCache()
  private entry?: { identity: string; worker: Worker; busy: boolean }
  private closed = false
  private inline?: { content: string; revision: string }

  prepareInline(content: string) {
    if (this.closed) throw cancelled()
    let buffer: Buffer | undefined
    if (this.inline?.content !== content) {
      buffer = Buffer.from(content, 'base64')
      this.inline = { content, revision: createHash('sha256').update(buffer).digest('hex') }
    }
    // A busy or retired worker still needs bytes. A page served by the
    // resident worker needs only its verified content revision.
    return { revision: this.inline.revision, readBuffer: () => buffer ?? Buffer.from(content, 'base64') }
  }

  discardOtherRevision(identity: string): void {
    if (this.entry && this.entry.identity !== identity) {
      void this.entry.worker.terminate()
      this.entry = undefined
    }
  }

  acquire(identity: string, create: () => Worker): Worker | undefined {
    if (this.closed) throw cancelled()
    if (this.entry?.busy) return undefined
    if (!this.entry) {
      const worker = create()
      this.entry = { identity, worker, busy: false }
      const retire = () => { if (this.entry?.worker === worker) this.entry = undefined }
      worker.once('error', retire)
      worker.once('exit', retire)
    }
    this.entry.busy = true
    return this.entry.worker
  }

  finish(worker: Worker, reusable: boolean): boolean {
    if (this.entry?.worker !== worker) return false
    if (!reusable) { this.entry = undefined; return false }
    this.entry.busy = false
    return true
  }

  close(): void {
    this.closed = true
    this.historyFiles.clear()
    this.inline = undefined
    if (this.entry) void this.entry.worker.terminate()
    this.entry = undefined
  }
}

export async function readOfficeFilePreviewAuthorized(input: Readonly<{
  context: ToolExecutionContext
  workbook?: OfficeWorkbookPreview
  target: ResolvedToolExecutionPath
  options: WorkspaceOfficePreviewOptions
  signal: AbortSignal
}>): Promise<WorkspaceOfficePreview> {
  if (input.signal.aborted) throw cancelled()
  return withCheckedHostReadableFileAsync({ context: input.context, target: input.target, read: async ({ descriptor }) => {
    const stats = fs.fstatSync(descriptor, { bigint: true })
    const revision = createHash('sha256').update([stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.size].map(String).join(':')).digest('hex')
    return runOfficePreview({ ...input, filename: input.target.absolutePath, descriptor, revision })
  } })
}

export async function readChatAttachmentOfficePreview(source: ChatAttachmentPreviewSource, options: WorkspaceOfficePreviewOptions, signal: AbortSignal, workbook?: OfficeWorkbookPreview): Promise<WorkspaceOfficePreview> {
  if (signal.aborted) throw cancelled()
  const original = readChatAttachmentPreviewTarget(source, workbook?.historyFiles)
  const stored = original.storedFile
  let result: WorkspaceOfficePreview
  const isSheet = officePreviewKind(original.name) === 'sheet'
  if (stored && isSheet) {
    const copy = await openChatStoredFile(stored)
    try {
      result = await runOfficePreview({ filename: original.name, descriptor: copy.handle.fd, stored,
        revision: stored.sha256.slice('sha256:'.length), options, signal, workbook })
      await copy.verify()
      verifyChatStoredFile(stored)
    } finally { await copy.handle.close() }
  } else if (!stored && isSheet && workbook) {
    result = await runOfficePreview({ filename: original.name, options, signal, workbook, ...workbook.prepareInline(original.content) })
  } else {
    const buffer = await readChatAttachmentBytes(original)
    const revision = stored?.sha256.slice('sha256:'.length) ?? createHash('sha256').update(buffer).digest('hex')
    result = await runOfficePreview({ filename: original.name, buffer, revision, options, signal, workbook })
  }
  if (signal.aborted) throw cancelled()
  const current = readChatAttachmentPreviewTarget(source, workbook?.historyFiles)
  if (current.name !== original.name || current.content !== original.content || current.storedFile?.id !== stored?.id
    || current.storedFile?.sha256 !== stored?.sha256 || current.storedFile?.byteLength !== stored?.byteLength) {
    throw new Error('附件内容已发生变化，请重新打开预览。')
  }
  return result
}

async function runOfficePreview(input: Readonly<{
  workbook?: OfficeWorkbookPreview
  filename: string; descriptor?: number; buffer?: Buffer; revision: string; stored?: ChatStoredFile; readBuffer?: () => Buffer
  options: WorkspaceOfficePreviewOptions; signal: AbortSignal
}>): Promise<WorkspaceOfficePreview> {
  const extension = path.extname(input.filename).toLowerCase()
  const kind = officePreviewKind(input.filename)
  if (!kind) throw new Error('此格式暂不支持 Office 内容预览，原始文件已保留。')
  const { revision } = input
  const workbookKey = JSON.stringify([input.filename, revision, input.stored?.id])
  input.workbook?.discardOtherRevision(workbookKey)
  if (input.options.expectedRevision !== undefined && input.options.expectedRevision !== revision) throw new Error('文件已发生变化，请刷新预览后重新选择内容。')
  if (input.options.mode === 'docx') {
    if (kind !== 'document') throw new Error('此文件不是 Word 文档。')
    if (input.signal.aborted) throw cancelled()
    // Keep the same checked descriptor / retained attachment authority as content view.
    return { kind: 'docx', revision, content: (input.buffer ?? fs.readFileSync(input.descriptor!)).toString('base64') }
  }
  const delimiter = extension === '.csv' ? ',' : extension === '.tsv' ? '\t' : undefined
  const createWorker = (retainWorkbook: boolean) => {
    const worker = new Worker(workerSource, { eval: true, workerData: {
      descriptor: input.descriptor, buffer: input.readBuffer ? input.readBuffer() : input.buffer, kind, options: input.options,
      modules: resolveOfficePreviewDependencies(), delimiter, retainWorkbook, expectedSha256: input.stored?.sha256,
    }, stdout: true, stderr: true })
    worker.unref()
    worker.stdout?.resume()
    worker.stderr?.resume()
    return worker
  }
  const retained = kind === 'sheet' ? input.workbook?.acquire(workbookKey, () => createWorker(true)) : undefined
  const worker = retained ?? createWorker(false)
  let reusable = false
  let cleanup = () => {}
  try {
    const value = await new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(cancelled())
      const exit = (code: number) => reject(new Error(`文档预览未能完成，读取进程已退出（${code}）。原始文件未修改。`))
      worker.once('error', reject)
      worker.once('exit', exit)
      worker.once('message', resolve)
      input.signal.addEventListener('abort', abort, { once: true })
      cleanup = () => {
        input.signal.removeEventListener('abort', abort)
        worker.off('error', reject).off('exit', exit).off('message', resolve)
      }
      if (input.signal.aborted) abort()
      else if (retained) worker.postMessage(input.options)
    })
    if (input.signal.aborted) throw cancelled()
    const result = record(value)
    if (result.ok !== true && result.error === 'chat_attachment_original_unavailable') throw new Error(result.error)
    if (result.ok !== true) throw new Error(`无法解析此文档，原始文件未修改。${typeof result.error === 'string' ? ` 详细信息：${result.error}` : ''}`)
    const data = previewResult(result.data)
    if (data.kind !== (input.options.mode === 'text' ? 'text' : kind)) throw new TypeError('Office preview response did not match its requested format.')
    reusable = true
    return { ...data, revision }
  } finally {
    try {
      if (!retained || !input.workbook?.finish(worker, reusable)) await worker.terminate()
    } finally { cleanup() }
  }
}
