// SPDX-License-Identifier: MPL-2.0
import { type ChildProcessByStdio, spawn } from 'node:child_process'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY,
  deserializeMessage, isJSONRPCResponse, ProtocolError, serializeMessage, type JSONRPCMessage,
} from '@modelcontextprotocol/client'
import { MCP_PROTOCOL_VERSION } from '@shared/extensions/mcp'
import { describeMcpFailure, McpOperationError } from '../tools/mcp/mcp-diagnostics'
import { currentDesktopBackend, type ComputerUseSidecarPathOptions } from './desktop-backend'

// Use the SDK stdio codec with the native worker's existing decoded line
// capacity and caller-owned cancellation. Client.request always adds a timer
// and the general MCP stdio transport caps frames at 10 MiB.
const MAX_STDIO_LINE_LENGTH = 32 * 1024 * 1024
const CLIENT_INFO = { name: 'hbs-computer-use-host', version: '0.1.0' }
const REQUEST_META = {
  [PROTOCOL_VERSION_META_KEY]: MCP_PROTOCOL_VERSION,
  [CLIENT_CAPABILITIES_META_KEY]: {},
  [CLIENT_INFO_META_KEY]: CLIENT_INFO,
}

export interface SidecarTextContentBlock {
  readonly type: 'text'
  readonly text: string
}

export interface SidecarImageContentBlock {
  readonly type: 'image'
  readonly data: string
  readonly mimeType: string
  readonly _meta?: Readonly<Record<string, unknown>>
}

export type SidecarContentBlock =
  | SidecarTextContentBlock
  | SidecarImageContentBlock

export interface SidecarToolCallResult {
  readonly content: readonly SidecarContentBlock[]
  readonly isError: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

interface PendingRpcRequest {
  readonly onInputWait?: (waiting: boolean) => void
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly cleanupAbort?: () => void
}

function parseContentBlocks(raw: unknown): readonly SidecarContentBlock[] {
  if (!Array.isArray(raw)) return Object.freeze([])
  const blocks: SidecarContentBlock[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') continue
    if (item.type === 'text' && typeof item.text === 'string') {
      blocks.push(Object.freeze({
        type: 'text' as const,
        text: item.text,
      }))
    } else if (
      item.type === 'image'
      && typeof item.data === 'string'
      && typeof item.mimeType === 'string'
    ) {
      blocks.push(Object.freeze({
        type: 'image' as const,
        data: item.data,
        mimeType: item.mimeType,
        ...(isRecord(item._meta) ? { _meta: Object.freeze({ ...item._meta }) } : {}),
      }))
    }
  }
  return Object.freeze(blocks)
}

export class ComputerUseSidecarClient {
  #child: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  #starting: Promise<void> | null = null
  #nextRequestId = 1
  #stdoutRemainder = ''
  readonly #pending = new Map<number, PendingRpcRequest>()
  readonly #pathOptions: ComputerUseSidecarPathOptions
  #terminateOnCancel = false
  #modern = false

  constructor(pathOptions: ComputerUseSidecarPathOptions = {}) {
    this.#pathOptions = pathOptions
  }

  isAlive(): boolean {
    return Boolean(this.#child && this.#child.exitCode === null && !this.#child.killed)
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: {
      readonly showTargetBorder?: boolean
      readonly signal?: AbortSignal
      readonly onRequestDispatched?: () => void
      readonly onInputWait?: (waiting: boolean) => void
    } = {},
  ): Promise<SidecarToolCallResult> {
    options.signal?.throwIfAborted()
    const desiredBorder = options.showTargetBorder ?? true
    await this.#ensureStarted(desiredBorder, options.signal)
    const rawResult = await this.#sendRequest(
      'tools/call',
      { name, arguments: args },
      options.signal,
      options.onRequestDispatched,
      options.onInputWait,
    )
    if (!isRecord(rawResult) || !Array.isArray(rawResult.content)) {
      throw new Error('computer_use_sidecar_invalid_tool_result')
    }
    return Object.freeze({
      content: parseContentBlocks(rawResult.content),
      isError: rawResult.isError === true,
    })
  }

  async readGuides(target: string, revision?: number) {
    if (this.#starting || !this.isAlive()) return
    const raw = await this.#sendRequest('tools/call', {
      name: 'configure_overlay', arguments: { guide_target: target, guide_revision: revision },
    })
    if (!isRecord(raw) || raw.isError === true) return
    const block = parseContentBlocks(raw.content)[0]
    const data: unknown = block?.type === 'text' ? JSON.parse(block.text) : null
    if (!isRecord(data)) return
    if (data.unchanged === true) return { unchanged: true }
    const version = typeof data.revision === 'number' ? data.revision : undefined
    if (data.clear === true) return { revision: version, retired: data.retired === true }
    const { png, rect, size } = data
    if (typeof png !== 'string' || !png.startsWith('iVBORw0KGgo') || !Array.isArray(size) || !Array.isArray(rect)
      || size.length !== 2 || rect.length !== 4 || ![...size, ...rect].every(Number.isSafeInteger)) return
    const [w,h] = size, [x,y,width,height] = rect
    if (x < 0 || y < 0 || width < 1 || height < 1 || w < x + width || h < y + height) return
    return { revision: version, png, box: [x / w, y / h, width / w, height / h] as const }
  }

  async configureOverlay(payload: {
    readonly overlay?: Readonly<Record<string, unknown>>
    readonly control_epoch?: number
    readonly yield_before_epoch?: number
    readonly clear_annotations?: boolean
    readonly user_wait?: boolean
  }): Promise<void> {
    if (this.#starting || !this.isAlive()) return
    try {
      const result = await this.#sendRequest('tools/call', {
        name: 'configure_overlay',
        arguments: payload,
      })
      if (payload.clear_annotations && (!isRecord(result) || result.isError === true)) {
        throw new Error('computer_use_clear_annotations_failed')
      }
    } catch (error) {
      if (payload.clear_annotations) throw error
      // Best-effort live overlay update; active tool calls also carry `_overlay`.
    }
  }

  async notifyTurnEnded(reason: string, restoreForeground = false, keepRecording = false): Promise<void> {
    if (this.#starting || !this.isAlive()) return
    try {
      await this.#sendRequest('tools/call', {
        name: 'turn_ended',
        arguments: {
          reason,
          restore_foreground: restoreForeground,
          ...(keepRecording && reason === 'turn_ended' && { keep_recording: true }),
        },
      })
    } catch {
      // Best-effort turn cleanup when sidecar is already shutting down.
    }
  }

  #detach(reason: string): void {
    this.#child = null
    this.#starting = null
    this.#stdoutRemainder = ''
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id)
      pending.cleanupAbort?.()
      pending.reject(new Error(reason))
    }
  }

  #disconnected(reason: string): void {
    this.#detach(reason)
    try { this.#pathOptions.onDisconnected?.() }
    catch { /* Disconnect callbacks must never disrupt child cleanup. */ }
  }

  async shutdown(): Promise<void> {
    const child = this.#child
    if (!child) {
      // Invalidate a pending executable verification before it can spawn.
      this.#starting = null
      return
    }
    if (!this.#starting && this.isAlive()) await this.notifyTurnEnded('shutdown', false)
    if (this.#child !== child) return
    this.#detach('computer_use_sidecar_shutdown')
    try {
      child.stdin.end()
    } catch {
      // Ignore closed pipe.
    }
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>((resolve) => {
        const onExit = () => resolve()
        child.once('exit', onExit)
        try {
          child.kill()
        } catch {
          child.removeListener('exit', onExit)
          resolve()
        }
      })
    }
  }

  async #ensureStarted(showTargetBorder: boolean, signal?: AbortSignal): Promise<void> {
    if (this.#starting) {
      await this.#starting
      signal?.throwIfAborted()
      return
    }
    if (this.isAlive()) return
    // A cancelled synchronous worker can still deliver data and exit events
    // after its replacement starts. Finish the previous connection first.
    if (this.#child) this.#disconnected('computer_use_sidecar_exited')
    const startPromise: Promise<void> = Promise.resolve().then(async () => {
      const backend = currentDesktopBackend()
      if (!backend) throw new Error('computer_use_platform_unsupported')
      const { executable, args, env } = await backend.launch(this.#pathOptions, showTargetBorder, signal)
      signal?.throwIfAborted()
      if (this.#starting !== startPromise) throw new Error('computer_use_sidecar_shutdown')
      this.#terminateOnCancel = backend.cancellation === 'terminate'
      this.#modern = backend.protocol === 'mcp'
      const child = spawn(executable, args, {
        cwd: path.dirname(executable),
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      this.#child = child
      this.#stdoutRemainder = ''

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        if (this.#child === child) this.#handleStdoutChunk(chunk)
      })
      let sawUacCancelled = false
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        const trimmed = chunk.trim()
        if (trimmed) {
          if (trimmed.includes('[hbs-cu-elevate] uac_cancelled')) {
            sawUacCancelled = true
          }
          console.warn('[ComputerUseSidecar]', trimmed)
        }
      })
      const handleDisconnect = (reason: string) => {
        if (this.#child === child) this.#disconnected(reason)
      }
      const handlePipeFailure = () => {
        if (this.#child !== child) return
        handleDisconnect(sawUacCancelled ? 'computer_use_uac_cancelled' : 'computer_use_sidecar_pipe_closed')
        try { child.kill() } catch { /* Already exited. */ }
      }
      child.stdin.on('error', handlePipeFailure)
      child.stdout.on('error', handlePipeFailure)
      child.stdout.once('end', handlePipeFailure)
      child.once('error', (err) => {
        handleDisconnect(`computer_use_sidecar_spawn_failed:${err.message}`)
      })
      child.once('exit', (code, exitSignal) => {
        handleDisconnect(
          code === 75 || sawUacCancelled
            ? 'computer_use_uac_cancelled'
            : `computer_use_sidecar_exited:${code ?? exitSignal ?? 'unknown'}`,
        )
      })

      if (this.#modern) {
        const info = await this.#sendRequest('server/discover', {}, signal)
        if (!isRecord(info) || !Array.isArray(info.supportedVersions) || !info.supportedVersions.includes(MCP_PROTOCOL_VERSION)) {
          throw new McpOperationError({ kind: 'unsupported-version', completion: 'not-started', message: 'computer_use_sidecar_unsupported_version' })
        }
        return
      }
      // The synchronous Linux helper only understands initialize and tools/call.
      await this.#sendRequest('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }, signal)
      this.#writeJsonLine({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
    })

    this.#starting = startPromise
    try {
      await startPromise
    } catch (error) {
      if (this.#starting === startPromise) {
        const child = this.#child
        this.#detach('computer_use_sidecar_start_failed')
        try { child?.kill() } catch { /* Ignore cleanup failure. */ }
      }
      throw error
    } finally {
      if (this.#starting === startPromise) {
        this.#starting = null
      }
    }
  }

  #writeJsonLine(payload: JSONRPCMessage): void {
    const child = this.#child
    if (!child || child.exitCode !== null || child.killed || child.stdin.destroyed) {
      throw new Error('computer_use_sidecar_stdin_unavailable')
    }
    child.stdin.write(serializeMessage(payload))
  }

  #sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onWritten?: () => void,
    onInputWait?: (waiting: boolean) => void,
  ): Promise<unknown> {
    signal?.throwIfAborted()
    const id = this.#nextRequestId++
    return new Promise<unknown>((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined
      if (signal) {
        const onAbort = () => {
          const entry = this.#pending.get(id)
          if (!entry) return
          this.#pending.delete(id)
          try {
            if (this.#terminateOnCancel) this.#child?.kill()
            else this.#writeJsonLine({
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId: id, reason: 'cancelled', _meta: REQUEST_META },
            })
          } catch { /* Child may already be closed. */ }
          reject(new Error('computer_use_sidecar_cancelled'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }

      this.#pending.set(id, { method, resolve, reject, cleanupAbort, onInputWait })
      try {
        const meta = onInputWait ? { ...REQUEST_META, progressToken: id } : REQUEST_META
        this.#writeJsonLine({
          jsonrpc: '2.0',
          id,
          method,
          params: this.#modern ? { ...params, _meta: meta } : params,
        })
        onWritten?.()
      } catch (error) {
        this.#pending.delete(id)
        cleanupAbort?.()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  #handleStdoutChunk(chunk: string): void {
    this.#stdoutRemainder += chunk
    for (;;) {
      const newlineIndex = this.#stdoutRemainder.indexOf('\n')
      if ((newlineIndex < 0 ? this.#stdoutRemainder.length : newlineIndex) > MAX_STDIO_LINE_LENGTH) {
        this.#failFrame('computer_use_sidecar_frame_too_large')
        return
      }
      if (newlineIndex < 0) return
      const rawLine = this.#stdoutRemainder.slice(0, newlineIndex).trim()
      this.#stdoutRemainder = this.#stdoutRemainder.slice(newlineIndex + 1)
      if (rawLine) this.#handleJsonLine(rawLine)
    }
  }

  #failFrame(reason: string): void {
    const child = this.#child
    this.#disconnected(reason)
    try { child?.kill() } catch { /* Already exited. */ }
  }

  #handleJsonLine(rawLine: string): void {
    let message: JSONRPCMessage
    try {
      message = deserializeMessage(rawLine)
    } catch {
      if (this.#modern) this.#failFrame('mcp_stdio_invalid_message')
      return
    }
    if ('method' in message && message.method === 'notifications/progress' && isRecord(message.params)) {
      const { progressToken, message: state } = message.params
      if (typeof progressToken === 'number' && (state === 'input_busy' || state === 'input_ready')) {
        this.#pending.get(progressToken)?.onInputWait?.(state === 'input_busy')
      }
      return
    }
    if (!isJSONRPCResponse(message) || typeof message.id !== 'number') return
    const pending = this.#pending.get(message.id)
    if (!pending) return
    this.#pending.delete(message.id)
    pending.cleanupAbort?.()

    const tool = pending.method === 'tools/call'
    if ('error' in message) {
      const error = new ProtocolError(message.error.code, message.error.message)
      pending.reject(new McpOperationError({ ...describeMcpFailure(error, tool), requestId: message.id }, error))
      return
    }
    if (this.#modern && message.result.resultType !== 'complete') {
      const interactive = message.result.resultType === 'input_required'
      pending.reject(new McpOperationError({
        kind: interactive ? 'unsupported-interaction' : 'protocol',
        message: interactive ? 'mcp_input_required_unsupported' : 'computer_use_sidecar_invalid_result',
        completion: tool ? 'unknown' : 'not-started', requestId: message.id,
      }))
      return
    }
    pending.resolve(message.result)
  }
}
