// SPDX-License-Identifier: MPL-2.0
import { terminalPlatform } from '../host/platform-composition'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { createReadStream, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { TerminalOutputReference, TerminalWorkbenchExecution, TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { AppResourceResult } from '@shared/links/appResources'
import { TerminalTextDecoder } from '@shared/terminal/terminalText'
import type { TerminalWorkbenchService } from './terminal-workbench-service'
import { readConfigDocument, replaceConfigDocumentAtomically } from '../config/config-file-persistence'

const PREVIEW_CHARACTERS = 24_000 // Auxiliary-context preview, never a storage/output limit.
const PREFIX = 'hongbaoshu://terminal-output/'
const SNAPSHOT_IDENTITY_NOTE = 'terminalId 是来源终端的稳定身份，path/address 是本次输出快照地址；不同快照可能来自同一终端。'
const NO_SELECTION = '当前会话还没有可读的终端：请在右侧终端面板新建或选中一个终端，或点击消息中命令的“运行”按钮，然后再读取终端输出。'
interface TerminalSource { title: string; startOffset: number; endOffset?: number; command?: string; executionId?: string; [key: string]: unknown }
interface TerminalBinding { terminalId: string; source: TerminalSource; snapshot?: string; [key: string]: unknown }
interface BindingDocument { schemaVersion: 1; sessions: Record<string, TerminalBinding>; draft?: TerminalBinding; [key: string]: unknown }
function bindingError(code: string, message: string): Error & { code: string } { return Object.assign(new Error(`${code}：${message}`), { code }) }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function isBinding(value: unknown): value is TerminalBinding {
  return record(value) && typeof value.terminalId === 'string' && /^[A-Za-z0-9_-]+$/u.test(value.terminalId)
    && record(value.source) && typeof value.source.title === 'string' && Number.isSafeInteger(value.source.startOffset) && Number(value.source.startOffset) >= 0
    && (value.source.endOffset === undefined || Number.isSafeInteger(value.source.endOffset) && Number(value.source.endOffset) >= Number(value.source.startOffset))
    && (value.source.command === undefined || typeof value.source.command === 'string')
    && (value.source.executionId === undefined || typeof value.source.executionId === 'string')
    && (value.snapshot === undefined || typeof value.snapshot === 'string' && /^hongbaoshu:\/\/terminal-output\/[a-f0-9-]{36}$/u.test(value.snapshot))
}
function sourceOf(terminal: TerminalWorkbenchSession, requestedExecution?: TerminalWorkbenchExecution): TerminalSource {
  const execution = requestedExecution ?? terminal.execution ?? terminal.executions?.at(-1)
  const last = terminal.lastCommand
  // A reused shell can still expose the previous completed command while its
  // latest execution is starting/running. Later manually entered commands win
  // by their output coordinates, without borrowing an older execution ID.
  if (execution && (requestedExecution || !last || execution.status === 'starting' || execution.status === 'running'
    || execution.outputEnd !== undefined && last.startOffset < execution.outputEnd
    || execution.outputEnd === undefined && execution.outputStart !== undefined && execution.outputStart >= last.startOffset)) {
    return { title: terminal.title, executionId: execution.id, command: execution.command,
      startOffset: execution.outputStart ?? (execution.status === 'starting' ? terminal.outputBytes : last?.startOffset ?? 0),
      endOffset: execution.outputEnd }
  }
  return { title: terminal.title, startOffset: last?.startOffset ?? 0, command: last?.command, executionId: undefined, endOffset: undefined }
}

/** User capture issues an opaque read-only handle. Neither terminal IDs nor paths grant model access. */
export class TerminalOutputReferences {
  private bindingState?: BindingDocument
  private bindingsByTerminal = new Map<string, TerminalBinding[]>()
  private readonly observedSources = new Map<string, TerminalSource>()
  constructor(private readonly root: string, private readonly terminals: Pick<TerminalWorkbenchService, 'getState' | 'readOutput'>) {}

  /** Selection survives process exit/restart; the caller decides whether it can be reused. */
  getSelectedTerminalId(sessionId: string | null): string | undefined {
    const document = this.readBindings()
    return sessionId ? (Object.hasOwn(document.sessions, sessionId) ? document.sessions[sessionId].terminalId : undefined)
      : document.draft?.terminalId
  }

  bindSelection(terminalId: string, sessionId: string | null): void {
    const terminal = this.terminals.getState().sessions.find(session => session.id === terminalId)
    if (!terminal) throw bindingError('terminal_session_not_found', '终端实例已不存在，请在右侧终端面板新建或重新选中终端。')
    const document = this.readBindings()
    const prior = sessionId ? Object.hasOwn(document.sessions, sessionId) ? document.sessions[sessionId] : undefined : document.draft
    const source = sourceOf(terminal)
    const binding: TerminalBinding = { ...prior, terminalId, source: { ...prior?.source, ...source } }
    if (prior?.terminalId !== terminalId) delete binding.snapshot
    if (sessionId) document.sessions = { ...document.sessions, [sessionId]: binding }
    else document.draft = binding
    this.saveBindings(document)
  }

  /** Called only from main-composer promotion, before its first turn is sent. */
  promoteDraft(sessionId: string): void {
    const document = this.readBindings()
    if (!document.draft) return
    if (!Object.hasOwn(document.sessions, sessionId)) document.sessions = { ...document.sessions, [sessionId]: document.draft }
    delete document.draft
    this.saveBindings(document)
  }

  /** Persist command coordinates, not every output chunk. The VT log owns bytes. */
  observeState(state: TerminalWorkbenchState): void {
    if (!this.bindingState) return
    const sources = new Map<string, TerminalSource>()
    const same = (a: TerminalSource | undefined, b: TerminalSource) => a && a.title === b.title && a.command === b.command
      && a.startOffset === b.startOffset && a.endOffset === b.endOffset && a.executionId === b.executionId
    for (const terminal of state.sessions) {
      const bindings = this.bindingsByTerminal.get(terminal.id)
      if (!bindings) continue
      const source = sourceOf(terminal)
      if (same(this.observedSources.get(terminal.id), source)) continue
      if (bindings.some(binding => !same(binding.source, source))) sources.set(terminal.id, source)
      else this.observedSources.set(terminal.id, source)
    }
    if (!sources.size) return
    const document = this.readBindings()
    const update = (binding: TerminalBinding) => {
      const source = sources.get(binding.terminalId)
      return source && !same(binding.source, source) ? { ...binding, source: { ...binding.source, ...source } } : binding
    }
    this.saveBindings({ ...document,
      sessions: Object.fromEntries(Object.entries(document.sessions).map(([id, binding]) => [id, update(binding)])),
      ...(document.draft ? { draft: update(document.draft) } : {}),
    })
  }

  private indexBindings(document: BindingDocument): BindingDocument {
    this.bindingState = document
    this.bindingsByTerminal.clear()
    this.observedSources.clear()
    for (const binding of [...Object.values(document.sessions), ...(document.draft ? [document.draft] : [])]) {
      const group = this.bindingsByTerminal.get(binding.terminalId)
      if (group) group.push(binding)
      else this.bindingsByTerminal.set(binding.terminalId, [binding])
    }
    return document
  }

  private readBindings(): BindingDocument {
    const stored = readConfigDocument(path.join(this.root, 'bindings.json'))
    if (stored.status === 'absent') return this.indexBindings({ schemaVersion: 1, sessions: {} })
    if (stored.status !== 'valid') throw bindingError('terminal_output_bindings_unreadable', '终端绑定文件无法读取，原文件已保留。请检查磁盘及文件权限后重试。')
    const value = stored.parsed
    if (value.schemaVersion !== 1) throw bindingError('terminal_output_bindings_version_unsupported', '终端绑定由其他版本保存，原文件已保留。请更新应用后重试。')
    if (!record(value.sessions) || Object.values(value.sessions).some(binding => !isBinding(binding)) || value.draft !== undefined && !isBinding(value.draft)) {
      throw bindingError('terminal_output_bindings_invalid', '终端绑定内容无法识别，原文件已保留。请检查绑定文件后重试。')
    }
    return this.indexBindings(value as unknown as BindingDocument)
  }

  private saveBindings(document: BindingDocument): void {
    mkdirSync(this.root, { recursive: true })
    replaceConfigDocumentAtomically(path.join(this.root, 'bindings.json'), JSON.stringify(document))
    this.indexBindings(document)
  }

  async readSelected(sessionId: string, args: Readonly<Record<string, unknown>>, assertCurrent: () => void): Promise<AppResourceResult> {
    assertCurrent()
    const document = this.readBindings()
    const binding = Object.hasOwn(document.sessions, sessionId) ? document.sessions[sessionId] : undefined
    if (!binding) throw bindingError('terminal_output_no_selection_for_conversation', NO_SELECTION)
    let snapshot = binding.snapshot
    const live = this.terminals.getState().sessions.some(session => session.id === binding.terminalId)
    if (!snapshot || args.offset === undefined || args.offset === 1) {
      snapshot = (live ? await this.capture(binding.terminalId, undefined, assertCurrent, true) : await this.captureRetained(binding, assertCurrent)).address
      assertCurrent()
      const current = this.readBindings()
      if (current.sessions[sessionId]?.terminalId === binding.terminalId) {
        current.sessions[sessionId] = { ...current.sessions[sessionId], snapshot }
        this.saveBindings(current)
      }
    }
    const result = await this.read({ ...args, path: snapshot }, assertCurrent)
    return live ? result : { ...result, message: `这是已关闭终端保留的输出，未恢复或重新运行进程。需要新的输出时，请在右侧终端面板新建终端。分页请同时使用 nextPath 和 nextOffset。${SNAPSHOT_IDENTITY_NOTE}` }
  }

  private async captureRetained(binding: TerminalBinding, assertCurrent: () => void): Promise<TerminalOutputReference> {
    const storageRoot = await realpath(path.dirname(this.root))
    const filename = path.join(storageRoot, `${binding.terminalId}.vt`)
    const metadata = await lstat(filename).catch(error => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })
    if (!metadata) {
      if (binding.snapshot) {
        const id = binding.snapshot.slice(PREFIX.length)
        const retained: unknown = JSON.parse(await readFile(path.join(this.root, `${id}.json`), 'utf8'))
        if (record(retained) && retained.id === id && retained.terminalId === binding.terminalId
          && retained.executionId === binding.source.executionId && retained.command === binding.source.command) {
          return { ...retained, address: binding.snapshot } as unknown as TerminalOutputReference
        }
      }
      throw bindingError('terminal_output_retained_log_missing', '之前绑定终端的输出文件已不存在。请在右侧终端面板新建或选中终端，或点击消息中命令的“运行”按钮。')
    }
    if (!metadata.isFile() || metadata.isSymbolicLink() || terminalPlatform.pathKey(await realpath(filename)) !== terminalPlatform.pathKey(filename)) throw bindingError('terminal_output_retained_log_invalid', '保留的终端日志位置已改变，请重新选择终端。')
    if (binding.source.startOffset > metadata.size) throw bindingError('terminal_output_retained_log_changed', '保留的终端日志已被修改，请重新选择终端。')
    const endOffset = binding.source.endOffset ?? metadata.size
    if (endOffset > metadata.size) throw bindingError('terminal_output_retained_log_changed', '保留的终端日志已被修改，请重新选择终端。')
    const file = await open(filename, 'r')
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size < metadata.size) throw bindingError('terminal_output_retained_log_changed', '保留的终端日志已被修改，请重新选择终端。')
      return await this.writeSnapshot({ terminalId: binding.terminalId, title: binding.source.title, command: binding.source.command,
        executionId: binding.source.executionId, startOffset: binding.source.startOffset, endOffset }, undefined, async offset => {
        const data = Buffer.alloc(Math.min(64 * 1024, endOffset - offset))
        const { bytesRead } = await file.read(data, 0, data.length, offset)
        return { data: data.subarray(0, bytesRead), nextOffset: offset + bytesRead }
      }, assertCurrent)
    } finally { await file.close() }
  }

  async capture(terminalId: string, selection?: string, assertCurrent: () => void = () => {}, includeRunningOutput = false, executionId?: string): Promise<TerminalOutputReference> {
    assertCurrent()
    const terminal = this.terminals.getState().sessions.find(session => session.id === terminalId)
    if (!terminal) throw new Error('terminal_session_not_found')
    const execution = executionId === undefined ? undefined
      : terminal.executions?.find(entry => entry.id === executionId) ?? (terminal.execution?.id === executionId ? terminal.execution : undefined)
    if (executionId !== undefined && !execution) throw new Error('terminal_execution_not_found')
    const source = sourceOf(terminal, execution)
    const knownCommand = selection === undefined || execution !== undefined
    return this.writeSnapshot({ terminalId, title: terminal.title,
      command: knownCommand ? source.command : undefined, executionId: knownCommand ? source.executionId : undefined,
      startOffset: source.startOffset,
      endOffset: source.endOffset ?? (source.executionId || includeRunningOutput ? terminal.outputBytes : terminal.lastCommand?.endOffset ?? terminal.outputBytes),
    }, selection, offset => this.terminals.readOutput(terminalId, offset), assertCurrent)
  }

  private async writeSnapshot(source: { terminalId: string; title: string; command?: string; executionId?: string; startOffset: number; endOffset: number }, selection: string | undefined,
    read: (offset: number) => Promise<{ data: Uint8Array; nextOffset: number }>, assertCurrent: () => void): Promise<TerminalOutputReference> {
    assertCurrent()
    const id = randomUUID()
    await mkdir(this.root, { recursive: true })
    const file = await open(path.join(this.root, `${id}.txt`), 'wx')
    let preview = '', totalCharacters = 0
    const append = async (text: string) => {
      assertCurrent()
      totalCharacters += text.length
      preview += text.slice(0, Math.max(0, PREVIEW_CHARACTERS - preview.length))
      await file.writeFile(text, 'utf8')
    }
    try {
      if (selection !== undefined) await append(selection)
      else {
        const decoder = new TerminalTextDecoder()
        let offset = source.startOffset
        const end = source.endOffset
        while (offset < end) {
          assertCurrent()
          const page = await read(offset)
          if (page.nextOffset <= offset) throw new Error('terminal_output_read_stalled')
          await append(decoder.push(page.data.subarray(0, end - offset)))
          offset = page.nextOffset
        }
        await append(decoder.push(new Uint8Array(), true))
      }
    } finally { await file.close() }
    const reference: TerminalOutputReference = { id, terminalId: source.terminalId, title: source.title,
      ...(source.executionId ? { executionId: source.executionId } : {}), ...(source.command ? { command: source.command } : {}),
      address: `${PREFIX}${id}`, text: preview, totalCharacters, previewOnly: totalCharacters > preview.length }
    assertCurrent()
    await writeFile(path.join(this.root, `${id}.json`), JSON.stringify(reference), { flag: 'wx' })
    return reference
  }

  async read(args: Readonly<Record<string, unknown>>, assertCurrent: () => void): Promise<AppResourceResult> {
    const address = typeof args.path === 'string' ? /^hongbaoshu:\/\/terminal-output\/([a-f0-9-]{36})(?:\?character_offset=(\d+))?$/u.exec(args.path) : null
    if (!address) throw new Error('terminal_reference_invalid')
    const id = address[1], characterOffset = Number(address[2] ?? 0)
    if (!Number.isSafeInteger(characterOffset)) throw new Error('terminal_reference_character_offset_invalid')
    const offset = args.offset === undefined ? 1 : args.offset
    const limit = args.limit === undefined ? 200 : args.limit
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1 || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new Error('terminal_reference_window_invalid')
    assertCurrent()
    const metadata: unknown = JSON.parse(await readFile(path.join(this.root, `${id}.json`), 'utf8'))
    if (!record(metadata) || metadata.id !== id || typeof metadata.terminalId !== 'string' || typeof metadata.title !== 'string'
      || metadata.command !== undefined && typeof metadata.command !== 'string'
      || metadata.executionId !== undefined && typeof metadata.executionId !== 'string') throw new Error('terminal_reference_invalid')
    const stream = createReadStream(path.join(this.root, `${id}.txt`), { encoding: 'utf8' })
    const rows: Array<{ line: number; text: string }> = []
    let line = 1, column = 0, characters = 0
    let next: { line: number; column: number } | undefined
    try {
      chunks: for await (const chunk of stream) {
        assertCurrent()
        const text = String(chunk)
        let cursor = 0
        while (cursor < text.length) {
          const newline = text.indexOf('\n', cursor)
          const end = newline < 0 ? text.length : newline
          const segment = text.slice(cursor, end)
          if (line >= offset) {
            const skip = line === offset ? Math.max(0, characterOffset - column) : 0
            if (skip > segment.length && newline >= 0) throw new Error('terminal_reference_character_offset_invalid')
            if (skip <= segment.length && (skip < segment.length || newline >= 0)) {
              let row = rows.at(-1)
              if (row?.line !== line) {
                const prefixLength = String(line).length + 1 + (rows.length ? 1 : 0)
                if (rows.length >= limit || characters + prefixLength + Math.min(2, segment.length - skip) > PREVIEW_CHARACTERS) { next = { line, column: column + skip }; break chunks }
                characters += prefixLength
                row = { line, text: '' }; rows.push(row)
              }
              let take = Math.min(segment.length - skip, PREVIEW_CHARACTERS - characters)
              // UTF-16 offsets never bisect a supplementary Unicode character.
              const last = segment.charCodeAt(skip + take - 1), following = segment.charCodeAt(skip + take)
              if (take > 0 && last >= 0xd800 && last <= 0xdbff && following >= 0xdc00 && following <= 0xdfff) take -= 1
              row.text += segment.slice(skip, skip + take); characters += take
              if (take < segment.length - skip) { next = { line, column: column + skip + take }; break chunks }
            }
          }
          column += segment.length
          if (newline < 0) break
          line += 1; column = 0; cursor = newline + 1
        }
      }
    } finally { stream.destroy() }
    assertCurrent()
    return { kind: 'app-resource', resource: 'terminal-output', action: 'read', path: String(args.path),
      terminalId: metadata.terminalId, terminalTitle: metadata.title,
      ...(typeof metadata.executionId === 'string' ? { executionId: metadata.executionId } : {}),
      ...(typeof metadata.command === 'string' ? { command: metadata.command } : {}),
      content: rows.map(row => `${row.line}\t${row.text}`).join('\n'), startLine: offset, endLine: rows.at(-1)?.line ?? offset - 1, startCharacterOffset: characterOffset,
      nextOffset: next?.line ?? null, nextCharacterOffset: next?.column ?? null, nextPath: next ? `${PREFIX}${id}${next.column ? `?character_offset=${next.column}` : ''}` : null,
      message: `Immutable snapshot of user-selected terminal output. Continue with both nextPath and nextOffset, including when a page ends inside a long line. This resource cannot accept terminal input. ${SNAPSHOT_IDENTITY_NOTE}` }
  }
}

export function isTerminalOutputAddress(value: unknown): value is string { return typeof value === 'string' && value.startsWith(PREFIX) }
let installed: TerminalOutputReferences | undefined
export function installTerminalOutputReferences(owner: TerminalOutputReferences): () => void { installed = owner; return () => { if (installed === owner) installed = undefined } }
export function readTerminalOutputReference(args: Readonly<Record<string, unknown>>, assertCurrent: () => void, sessionId: string): Promise<AppResourceResult> {
  if (!installed) throw new Error('terminal_output_owner_unavailable')
  if (args.path === `${PREFIX}selected`) return installed.readSelected(sessionId, args, assertCurrent)
  return installed.read(args, assertCurrent)
}
