// SPDX-License-Identifier: MPL-2.0
import type { ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'

export type CodexAppServerProtocolId = string | number

export interface CodexAppServerProtocolRequest {
  id: CodexAppServerProtocolId
  method: string
  params?: Record<string, unknown>
}

export interface CodexAppServerProtocolNotification {
  method: string
  params?: Record<string, unknown>
}

interface ProtocolResponse {
  id: CodexAppServerProtocolId
  result?: unknown
  error?: {
    message?: string
    code?: number
    data?: unknown
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isProtocolId(value: unknown): value is CodexAppServerProtocolId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
}

export class CodexAppServerTransport {
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private stdoutParts: string[] = []
  private requestCounter = 0
  private closed = false
  private readonly pendingResponses = new Map<string, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  constructor(
    private readonly proc: ChildProcess,
    private readonly hooks: {
      onNotification: (message: CodexAppServerProtocolNotification) => void
      onServerRequest: (message: CodexAppServerProtocolRequest) => Promise<void> | void
      onProtocolWarning?: (message: string) => void
      onProtocolFatal?: (error: Error) => void
    },
  ) {
    this.proc.stdout?.on('data', (data: Buffer) => {
      this.consumeStdout(this.stdoutDecoder.write(data))
    })
    this.proc.stdout?.on('end', () => this.consumeStdout(this.stdoutDecoder.end()))
    this.proc.on('close', () => {
      this.closed = true
      this.stdoutParts = []
      this.rejectAllPending(new Error('Codex app-server closed'))
    })
    this.proc.on('error', (error) => {
      this.failProtocol(error instanceof Error ? error : new Error(String(error)))
    })
    const stdin = this.proc.stdin as (NodeJS.WritableStream & {
      on?: (event: string, listener: (error: Error) => void) => void
    }) | null
    stdin?.on?.('error', (error) => {
      this.failProtocol(error instanceof Error ? error : new Error(String(error)))
    })
  }

  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId(method)
    const payload: CodexAppServerProtocolRequest = { method, id, ...(params ? { params } : {}) }

    return await new Promise<T>((resolve, reject) => {
      this.pendingResponses.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      })
      const writeError = this.write(payload as unknown as Record<string, unknown>)
      if (writeError) this.failProtocol(writeError)
    })
  }

  notify(method: string, params?: Record<string, unknown>) {
    const writeError = this.write({ method, ...(params ? { params } : {}) })
    if (writeError) this.failProtocol(writeError)
  }

  respond(id: CodexAppServerProtocolId, result: unknown) {
    const writeError = this.write({ id, result })
    if (writeError) this.failProtocol(writeError)
  }

  respondError(id: CodexAppServerProtocolId, code: number, message: string, data?: unknown) {
    const writeError = this.write({
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    })
    if (writeError) this.failProtocol(writeError)
  }

  private write(message: Record<string, unknown>): Error | null {
    const stdin = this.proc.stdin as (NodeJS.WritableStream & {
      destroyed?: boolean
      writable?: boolean
      writableEnded?: boolean
    }) | null
    if (
      this.closed
      || !stdin
      || stdin.destroyed === true
      || stdin.writable === false
      || stdin.writableEnded === true
    ) {
      return new Error('Codex app-server stdin is not writable')
    }
    try {
      stdin.write(`${JSON.stringify(message)}\n`, (error?: Error | null) => {
        if (error) this.failProtocol(error)
      })
      return null
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error))
    }
  }

  private nextId(method: string) {
    this.requestCounter += 1
    return `codex-${method}-${this.requestCounter}`
  }

  private consumeStdout(chunk: string) {
    let offset = 0
    while (!this.closed && offset < chunk.length) {
      const newlineIndex = chunk.indexOf('\n', offset)
      if (newlineIndex < 0) {
        this.stdoutParts.push(chunk.slice(offset))
        return
      }
      this.stdoutParts.push(chunk.slice(offset, newlineIndex))
      const line = this.stdoutParts.join('')
      this.stdoutParts = []
      offset = newlineIndex + 1
      const trimmed = line.trim()
      if (trimmed) this.handleLine(trimmed)
    }
  }

  private handleLine(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.hooks.onProtocolWarning?.(`Codex app-server 输出了非 JSON 行: ${line.slice(0, 200)}`)
      return
    }
    if (!isRecord(parsed)) {
      this.hooks.onProtocolWarning?.(`Codex app-server 输出了非对象 JSON 行: ${line.slice(0, 200)}`)
      return
    }

    if (isProtocolId(parsed.id) && !('method' in parsed)) {
      const response = parsed as unknown as ProtocolResponse
      if (typeof response.id !== 'string') return
      const pending = this.pendingResponses.get(response.id)
      if (!pending) return
      this.pendingResponses.delete(response.id)
      if (isRecord(parsed.error)) {
        pending.reject(new Error(
          typeof parsed.error.message === 'string'
            ? parsed.error.message
            : `Codex app-server 请求失败: ${response.id}`,
        ))
      } else if (parsed.error !== undefined && parsed.error !== null) {
        pending.reject(new Error(`Codex app-server 请求失败: ${response.id}`))
      } else {
        pending.resolve(response.result)
      }
      return
    }

    const params = isRecord(parsed.params) ? parsed.params : undefined
    if (typeof parsed.method === 'string' && isProtocolId(parsed.id)) {
      void this.hooks.onServerRequest({
        id: parsed.id,
        method: parsed.method,
        ...(params ? { params } : {}),
      })
      return
    }

    if (typeof parsed.method === 'string') {
      this.hooks.onNotification({
        method: parsed.method,
        ...(params ? { params } : {}),
      })
    }
  }

  private rejectAllPending(error: Error) {
    for (const [id, pending] of this.pendingResponses.entries()) {
      this.pendingResponses.delete(id)
      pending.reject(error)
    }
  }

  private failProtocol(error: Error) {
    if (this.closed) return
    this.closed = true
    this.stdoutParts = []
    this.rejectAllPending(error)
    this.hooks.onProtocolFatal?.(error)
  }
}
