// SPDX-License-Identifier: MPL-2.0
import { parseJSONRPCMessage, STDIO_DEFAULT_MAX_BUFFER_SIZE, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client'
import { StringDecoder } from 'node:string_decoder'
import type { McpStdioProcess } from './mcp-process-containment'
import { terminateProcess, terminateMcpProcessAndWait } from './mcp-process-lifecycle'
import { HostMcpClient, type HostMcpClientOptions } from './mcp-client'
import { McpStdioFrameDroppedError } from './mcp-diagnostics'
import { MCP_PROTOCOL_VERSION } from '@shared/extensions/mcp'

const MAX_MCP_STDIO_FRAME_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE
const MAX_MCP_STDERR_TAIL_BYTES = 1024 * 1024
const MAX_MCP_STDIO_BUFFER_BYTES = MAX_MCP_STDIO_FRAME_BYTES + 4
const MAX_MCP_STDIO_SAMPLE_CHARS = 5_000
const MCP_PROTOCOL_LIMIT_ERROR = 'mcp_stdio_protocol_limit_exceeded'

export interface McpStdioClientOptions extends HostMcpClientOptions {
  clientName?: string
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onProtocolFailure?: (error: Error) => void
}

/** Frames an already-authorized broker process. It never spawns a process. */
class HostStdioTransport implements Transport {
  private receiveBuffer = Buffer.allocUnsafe(8 * 1024)
  private receiveStart = 0
  private receiveEnd = 0
  private failed = false
  private recoverableFrames = false
  private discardingFrame = false
  private failure?: Error
  private stderrBuffer = Buffer.allocUnsafe(8 * 1024)
  private stderrStart = 0
  private stderrLength = 0
  private stderrOmittedBytes = 0
  private stderrLineLength = 0
  private stdoutSample = ''
  private privateDiagnostics = false
  private pendingDiscovery?: string | number
  probeExited = false

  onmessage?: Transport['onmessage']
  onerror?: Transport['onerror']
  onclose?: Transport['onclose']

  constructor(private readonly proc: McpStdioProcess, private readonly options: McpStdioClientOptions) {}

  get pid(): number | undefined { return this.proc.pid }

  allowFrameRecovery() { this.recoverableFrames = true }

  private readonly onStdout = (chunk: Buffer) => {
    if (this.failed) return
    const text = chunk.toString('utf8')
    if (!this.privateDiagnostics) { this.captureStdout(text); this.options.onStdout?.(text) }
    this.consume(chunk)
  }
  private readonly onStderr = (chunk: Buffer) => {
    if (this.failed || this.privateDiagnostics) return
    this.consumeStderr(chunk)
  }
  private readonly onProcessClose = () => {
    this.probeExited = !this.failed && this.pendingDiscovery !== undefined
    this.flushStderr(); this.fail(new Error('MCP server process closed')); this.detach()
  }
  private readonly onProcessError = (error: Error) => { this.flushStderr(); this.fail(error) }

  async start(): Promise<void> {
    if (this.failed) throw this.failure ?? new Error('MCP transport closed')
    this.proc.stdout.on('data', this.onStdout)
    this.proc.stderr.on('data', this.onStderr)
    this.proc.stdin.on('error', this.onProcessError)
    this.proc.on('close', this.onProcessClose)
    this.proc.on('error', this.onProcessError)
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.failed) throw this.failure ?? new Error('MCP transport closed')
    if ('method' in message && message.method === 'server/discover' && 'id' in message) this.pendingDiscovery = message.id
    else if ('method' in message && message.method === 'initialize') this.pendingDiscovery = undefined
    await new Promise<void>((resolve, reject) => {
      this.proc.stdin.write(JSON.stringify(message) + '\n', (error) => { if (error) reject(error); else resolve() })
    })
  }

  async close(): Promise<void> {
    if (this.failed) return
    this.flushStderr()
    this.failed = true
    this.onclose?.()
    // The Host may allow an idle server to flush on EOF before terminating it.
    // Drain output and consume late pipe errors until that exact process exits.
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) this.detach()
  }

  private detach(): void {
    this.proc.stdout.off('data', this.onStdout)
    this.proc.stderr.off('data', this.onStderr)
    this.proc.stdin.off('error', this.onProcessError)
    this.proc.off('close', this.onProcessClose)
    this.proc.off('error', this.onProcessError)
  }

  private fail(error: Error): void {
    if (this.failed) return
    this.failure = error
    this.onerror?.(error)
    void this.close()
  }

  get stdout() {
    return this.stdoutSample.slice(-4000)
  }

  get stderr() {
    // Keep the existing short diagnostic projection separate from the 1 MiB cache.
    const bytes = this.stderrTail(Math.min(this.stderrLength, MAX_MCP_STDIO_SAMPLE_CHARS * 4))
    const decoder = new StringDecoder('utf8')
    const text = decoder.write(bytes) + (this.failed ? decoder.end() : '')
    const omitted = this.stderrOmittedBytes > 0 || this.stderrLength > bytes.length || text.length > 4000
    const note = omitted ? '\n[stderr truncated: showing diagnostic tail; earlier text omitted]' : ''
    let start = Math.max(0, text.length - (4000 - note.length))
    if (start > 0 && text.charCodeAt(start) >= 0xDC00 && text.charCodeAt(start) <= 0xDFFF
        && text.charCodeAt(start - 1) >= 0xD800 && text.charCodeAt(start - 1) <= 0xDBFF) start++
    return text.slice(start) + note
  }

  protectPrivateDiagnostics() {
    // Late responses can follow cancellation. Raw samples stay off for this connection.
    this.privateDiagnostics = true
    this.stdoutSample = ''; this.stderrLineLength = 0
    this.stderrStart = 0; this.stderrLength = 0; this.stderrOmittedBytes = 0
  }

  private captureStdout(chunk: string) {
    this.stdoutSample = `${this.stdoutSample}${chunk}`.slice(-MAX_MCP_STDIO_SAMPLE_CHARS)
  }

  private consume(chunk: Buffer) {
    if (this.failed || chunk.length === 0) return
    let offset = 0
    while (offset < chunk.length && !this.failed) {
      if (this.discardingFrame) {
        const newline = chunk.indexOf(0x0a, offset)
        if (newline < 0) return
        this.discardingFrame = false
        offset = newline + 1
        this.onerror?.(new McpStdioFrameDroppedError())
        continue
      }
      const available = MAX_MCP_STDIO_BUFFER_BYTES - this.receiveLength
      if (available <= 0) {
        this.failProtocolLimit()
        return
      }
      const byteLength = Math.min(available, chunk.length - offset)
      if (!this.appendReceiveChunk(chunk.subarray(offset, offset + byteLength))) {
        this.failProtocolLimit()
        return
      }
      offset += byteLength

      this.consumeJsonLines()
    }
  }

  private consumeStderr(chunk: Buffer) {
    let offset = 0
    while (offset < chunk.length && !this.failed) {
      const newline = chunk.indexOf(0x0a, offset)
      const end = newline < 0 ? chunk.length : newline
      this.appendStderrBytes(chunk.subarray(offset, end))
      this.stderrLineLength += end - offset
      if (newline < 0) return
      this.emitStderrLine()
      this.appendStderrBytes(chunk.subarray(newline, newline + 1))
      offset = newline + 1
    }
  }

  /** A byte ring keeps diagnostic retention bounded without stopping the protocol stream. */
  private appendStderrBytes(chunk: Buffer): void {
    if (chunk.length === 0) return
    const requiredLength = Math.min(MAX_MCP_STDERR_TAIL_BYTES, this.stderrLength + chunk.length)
    if (requiredLength > this.stderrBuffer.length) {
      let nextCapacity = this.stderrBuffer.length
      while (nextCapacity < requiredLength) {
        nextCapacity = Math.min(MAX_MCP_STDERR_TAIL_BYTES, nextCapacity * 2)
      }
      const nextBuffer = Buffer.allocUnsafe(nextCapacity)
      const first = Math.min(this.stderrLength, this.stderrBuffer.length - this.stderrStart)
      this.stderrBuffer.copy(nextBuffer, 0, this.stderrStart, this.stderrStart + first)
      this.stderrBuffer.copy(nextBuffer, first, 0, this.stderrLength - first)
      this.stderrBuffer = nextBuffer
      this.stderrStart = 0
    }
    if (chunk.length >= MAX_MCP_STDERR_TAIL_BYTES) {
      this.stderrOmittedBytes += this.stderrLength + chunk.length - MAX_MCP_STDERR_TAIL_BYTES
      chunk.copy(this.stderrBuffer, 0, chunk.length - MAX_MCP_STDERR_TAIL_BYTES)
      this.stderrStart = 0
      this.stderrLength = MAX_MCP_STDERR_TAIL_BYTES
      return
    }
    const omitted = Math.max(0, this.stderrLength + chunk.length - this.stderrBuffer.length)
    this.stderrOmittedBytes += omitted
    this.stderrStart = (this.stderrStart + omitted) % this.stderrBuffer.length
    this.stderrLength -= omitted
    const writeAt = (this.stderrStart + this.stderrLength) % this.stderrBuffer.length
    const first = Math.min(chunk.length, this.stderrBuffer.length - writeAt)
    chunk.copy(this.stderrBuffer, writeAt, 0, first)
    chunk.copy(this.stderrBuffer, 0, first)
    this.stderrLength += chunk.length
  }

  private stderrTail(length: number): Buffer {
    const retained = Math.min(length, this.stderrLength)
    const start = (this.stderrStart + this.stderrLength - retained) % this.stderrBuffer.length
    const first = Math.min(retained, this.stderrBuffer.length - start)
    const bytes = first === retained ? this.stderrBuffer.subarray(start, start + first)
      : Buffer.concat([this.stderrBuffer.subarray(start, start + first), this.stderrBuffer.subarray(0, retained - first)])
    let utf8Start = 0
    while (utf8Start < bytes.length && (bytes[utf8Start]! & 0xc0) === 0x80) utf8Start++
    return bytes.subarray(utf8Start)
  }

  private emitStderrLine() {
    const bytes = this.stderrTail(this.stderrLineLength)
    const lineEnd = bytes.at(-1) === 0x0d ? bytes.length - 1 : bytes.length
    const omitted = this.stderrLineLength - bytes.length
    const line = bytes.toString('utf8', 0, lineEnd)
    this.stderrLineLength = 0
    this.options.onStderr?.(line + (omitted > 0 ? `\n[stderr truncated: ${omitted} earlier bytes omitted; showing retained tail]` : ''))
  }

  private flushStderr() {
    if (this.failed || this.stderrLineLength === 0) return
    this.emitStderrLine()
  }

  private get receiveLength(): number {
    return this.receiveEnd - this.receiveStart
  }

  private activeReceiveBuffer(): Buffer {
    return this.receiveBuffer.subarray(this.receiveStart, this.receiveEnd)
  }

  /** Appends with amortized growth so fragmented frames are copied O(n). */
  private appendReceiveChunk(chunk: Buffer): boolean {
    const activeLength = this.receiveLength
    const requiredLength = activeLength + chunk.length
    if (requiredLength > MAX_MCP_STDIO_BUFFER_BYTES) {
      return false
    }

    if (this.receiveBuffer.length - this.receiveEnd >= chunk.length) {
      chunk.copy(this.receiveBuffer, this.receiveEnd)
      this.receiveEnd += chunk.length
      return true
    }

    if (this.receiveStart > 0 && this.receiveBuffer.length >= requiredLength) {
      this.receiveBuffer.copy(this.receiveBuffer, 0, this.receiveStart, this.receiveEnd)
      this.receiveStart = 0
      this.receiveEnd = activeLength
      chunk.copy(this.receiveBuffer, this.receiveEnd)
      this.receiveEnd += chunk.length
      return true
    }

    let nextCapacity = this.receiveBuffer.length
    while (nextCapacity < requiredLength) {
      nextCapacity = Math.min(MAX_MCP_STDIO_BUFFER_BYTES, Math.max(nextCapacity * 2, 8 * 1024))
    }
    const nextBuffer = Buffer.allocUnsafe(nextCapacity)
    this.receiveBuffer.copy(nextBuffer, 0, this.receiveStart, this.receiveEnd)
    chunk.copy(nextBuffer, activeLength)
    this.receiveBuffer = nextBuffer
    this.receiveStart = 0
    this.receiveEnd = requiredLength
    return true
  }

  private consumeReceiveBytes(byteLength: number) {
    this.receiveStart += byteLength
    if (this.receiveStart >= this.receiveEnd) {
      this.receiveStart = 0
      this.receiveEnd = 0
    }
  }

  private consumeJsonLines() {
    while (true) {
      const buffer = this.activeReceiveBuffer()
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) {
        if (buffer.length > MAX_MCP_STDIO_FRAME_BYTES) {
          if (!this.recoverableFrames) this.failProtocolLimit()
          else {
            this.consumeReceiveBytes(buffer.length)
            this.receiveBuffer = Buffer.allocUnsafe(8 * 1024)
            this.discardingFrame = true
          }
        }
        return
      }
      if (newline > MAX_MCP_STDIO_FRAME_BYTES) {
        if (!this.recoverableFrames) { this.failProtocolLimit(); return }
        this.consumeReceiveBytes(newline + 1)
        this.onerror?.(new McpStdioFrameDroppedError())
        continue
      }
      const lineEnd = newline > 0 && buffer[newline - 1] === 0x0d
        ? newline - 1
        : newline
      const line = buffer.subarray(0, lineEnd).toString('utf8').trim()
      this.consumeReceiveBytes(newline + 1)
      if (line) this.handleJsonText(line)
      if (this.failed) return
    }
  }

  private handleJsonText(text: string) {
    if (/^content-length:\s*\d+$/iu.test(text)) {
      this.failProtocolLimit('mcp_stdio_invalid_message')
      return
    }
    let message: JSONRPCMessage
    try {
      message = parseJSONRPCMessage(JSON.parse(text))
    } catch {
      if (this.recoverableFrames) {
        this.failProtocolLimit('mcp_stdio_invalid_message')
        return
      }
      // Pre-handshake non-JSON-RPC stdout banners (e.g. dotenv@17 or probe exit logs)
      // are recorded into stderr diagnostics without terminating the process,
      // poisoning lifecycle protocolFailure, or clearing probeExited.
      if (!this.privateDiagnostics) {
        this.consumeStderr(Buffer.from(`[stdout] ${text}\n`, 'utf8'))
      }
      return
    }
    if (!('method' in message) && message.id === this.pendingDiscovery) this.pendingDiscovery = undefined
    this.onmessage?.(message)
  }

  private failProtocolLimit(code = MCP_PROTOCOL_LIMIT_ERROR) {
    if (this.failed) return
    this.receiveStart = 0
    this.receiveEnd = 0
    this.stderrLineLength = 0
    const error = new Error(code)
    this.options.onProtocolFailure?.(error)
    this.fail(error)
    terminateProcess(this.proc)
  }
}

export function createStdioMcpClient(proc: McpStdioProcess, options: McpStdioClientOptions = {}): HostMcpClient {
  return new HostMcpClient(new HostStdioTransport(proc, options), options.clientName ?? 'HongBaoShu Workbench', { ...options, transportKind: 'stdio' })
}

/** Probe exits can consume an old server's pipe. Relaunch only during negotiation,
 * through the same authorized Host launcher, then initialize without another probe. */
export async function connectStdioMcpClient(
  launch: (signal: AbortSignal, timeoutMs: number) => Promise<McpStdioProcess>,
  options: McpStdioClientOptions & { onStarted?: (proc: McpStdioProcess, client: HostMcpClient) => void },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ proc: McpStdioProcess; client: HostMcpClient; info: Record<string, unknown> }> {
  const combined = signal ?? new AbortController().signal
  let legacy = false
  while (true) {
    combined.throwIfAborted()
    options.assertCurrent?.()
    const proc = await launch(combined, timeoutMs)
    const transport = new HostStdioTransport(proc, options)
    const client = new HostMcpClient(transport, options.clientName ?? 'HongBaoShu Workbench', { ...options, transportKind: 'stdio' })
    try {
      options.onStarted?.(proc, client)
      combined.throwIfAborted()
      const info = await client.connect(timeoutMs, combined, legacy ? { kind: 'legacy' } : undefined)
      combined.throwIfAborted()
      options.assertCurrent?.()
      return { proc, client, info }
    } catch (error) {
      await client.close()
      await terminateMcpProcessAndWait(proc)
      if (combined.aborted || legacy || !transport.probeExited || options.protocolPolicy === MCP_PROTOCOL_VERSION) throw error
      legacy = true
    }
  }
}
