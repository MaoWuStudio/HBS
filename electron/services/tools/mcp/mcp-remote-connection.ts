// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_MCP_STARTUP_TIMEOUT_MS, DEFAULT_MCP_TOOL_TIMEOUT_MS } from '@shared/extensions/mcp'
import type { HostMcpClient, McpClientConnection, McpRequestObserver } from './mcp-client'
import { describeMcpFailure, McpOperationError } from './mcp-diagnostics'
import { mcpRequestNotSent, remoteFailure } from './mcp-remote-errors'
import { prepareMcpToolCall } from './mcp-catalog'

/** One operation owns its deadline, including waits and connection recovery. */
class OperationBudget {
  readonly deadline: number
  readonly signal: AbortSignal
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(readonly label: string, readonly timeoutMs: number, signals: AbortSignal[]) {
    this.deadline = Date.now() + timeoutMs
    const timeout = new AbortController()
    this.timer = setTimeout(() => timeout.abort(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    this.signal = AbortSignal.any([...signals, timeout.signal])
  }
  remaining(): number {
    if (this.signal.aborted) throw this.signal.reason instanceof Error ? this.signal.reason : new Error('MCP request aborted')
    const remaining = this.deadline - Date.now()
    if (remaining <= 0) throw new Error(`${this.label} timed out after ${this.timeoutMs}ms`)
    return remaining
  }
  async wait<T>(pending: Promise<T>): Promise<T> {
    try { this.remaining() } catch (error) { void pending.catch(() => undefined); throw error }
    let detach = () => {}
    const aborted = new Promise<never>((_, reject) => {
      const abort = () => reject(this.signal.reason instanceof Error ? this.signal.reason : new Error('MCP request aborted'))
      this.signal.addEventListener('abort', abort, { once: true })
      detach = () => this.signal.removeEventListener('abort', abort)
      if (this.signal.aborted) abort()
    })
    try { return await Promise.race([pending, aborted]) } finally { detach() }
  }
  dispose(): void { clearTimeout(this.timer) }
}

const MAX_RETRY_BACKOFF_MS = 1_000

function computeRetryBackoffMs(attempt: number): number {
  if (attempt <= 1) return 0
  return Math.min(MAX_RETRY_BACKOFF_MS, 10 * (2 ** Math.min(attempt - 2, 7)))
}

function waitAbortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('MCP request aborted'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(signal?.reason instanceof Error ? signal.reason : new Error('MCP request aborted'))
    }
    const timer = delayMs > 0
      ? setTimeout(() => { cleanup(); resolve() }, delayMs)
      : setImmediate(() => { cleanup(); resolve() })
    const cleanup = () => {
      if (delayMs > 0) clearTimeout(timer as ReturnType<typeof setTimeout>)
      else clearImmediate(timer as ReturnType<typeof setImmediate>)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Recovery of one remote connection, retaining its Host-owned transport recipe.
 * Protocol codecs stay in HostMcpClient; modern response loss follows MCP. */
export class RemoteMcpConnection implements McpClientConnection {
  private client: HostMcpClient
  private readonly lifetime = new AbortController()
  private connecting?: Promise<Record<string, unknown>>
  private initialized = false
  private closing?: Promise<void>

  constructor(
    private readonly createClient: () => HostMcpClient,
    private readonly assertCurrent: () => void = () => {},
    private readonly trustToolAnnotations = false,
  ) {
    this.client = createClient()
  }

  get stdout(): string { return this.client.stdout }
  get stderr(): string { return this.client.stderr }
  get catalogExpiresAt(): number | undefined { return this.client.catalogExpiresAt }
  get needsToolCatalog(): boolean { return this.client.needsToolCatalog }
  get hasFreshToolCatalog(): boolean { return this.client.hasFreshToolCatalog }

  connect(timeoutMs = DEFAULT_MCP_STARTUP_TIMEOUT_MS, signal?: AbortSignal): Promise<Record<string, unknown>> {
    this.connecting ??= (async () => {
      const linked = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])])
      const probeDeadlineAt = Date.now() + timeoutMs
      let reissued = false
      let retryAttempt = 0
      while (true) {
        linked.throwIfAborted(); this.assertCurrent()
        try {
          const info = await this.client.connect(timeoutMs, linked, undefined,
            reissued ? Math.max(1, probeDeadlineAt - Date.now()) : undefined)
          this.initialized = true
          return info
        } catch (error) {
          if (linked.aborted || remoteFailure(error)?.recovery !== 'response-interrupted') throw error
          if (Date.now() >= probeDeadlineAt) throw new Error(`server/discover timed out after ${timeoutMs}ms`, { cause: error })
          await this.client.close()
          retryAttempt++
          const remaining = Math.max(0, probeDeadlineAt - Date.now())
          const delayMs = Math.min(computeRetryBackoffMs(retryAttempt), remaining)
          await waitAbortableDelay(delayMs, linked)
          linked.throwIfAborted(); this.assertCurrent()
          if (Date.now() >= probeDeadlineAt) throw new Error(`server/discover timed out after ${timeoutMs}ms`, { cause: error })
          this.client = this.createClient()
          reissued = true
        }
      }
    })()
    return this.connecting
  }

  async request<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_MCP_TOOL_TIMEOUT_MS, signal?: AbortSignal, observer?: McpRequestObserver): Promise<T> {
    let mayHaveExecuted = false
    let earlierCompletionUnknown = false
    try {
      return await this.withBudget(method, timeoutMs, signal, async budget => {
        if (!this.initialized) throw new Error('MCP client not initialized')
        let interruptedAttempts = 0
        const rejectedHeaders = new Set<string>()
        const headerKey = (headers: Record<string, string>) => JSON.stringify([...new Headers(headers)])
        // A stream replay keeps both routing and output schema from dispatch.
        let toolCall = method === 'tools/call' ? this.client.toolCallPlan(params) : undefined
        let sessionReinitialized = false
        while (true) {
          this.check(budget)
          try {
            mayHaveExecuted = method === 'tools/call' || method === 'prompts/get'
            return await budget.wait(this.client.request<T>(method, params, budget.remaining(), budget.signal, observer, toolCall))
          } catch (error) {
            const diagnostic = describeMcpFailure(error, mayHaveExecuted)
            const { completion } = diagnostic
            const failure = remoteFailure(error)
            if (completion === 'rejected' || completion === 'not-started'
              || (diagnostic.kind === 'transport' && !failure && mcpRequestNotSent(error))) mayHaveExecuted = false
            this.check(budget)
            if (failure?.recovery === 'session-expired' && completion === 'not-started' && !sessionReinitialized) {
              // MCP 2025 Streamable HTTP: a plain HTTP 404 for an existing Mcp-Session-Id
              // means the server expired the session before running the request. Re-initialize once.
              sessionReinitialized = true
              await this.client.close().catch(() => undefined)
              this.check(budget)
              this.client = this.createClient()
              await budget.wait(this.client.connect(budget.remaining(), budget.signal))
              this.check(budget)
              if (toolCall) {
                await prepareMcpToolCall(this.client, budget.remaining(), budget.signal)
                this.check(budget)
                toolCall = this.client.toolCallPlan(params)
              }
              continue
            }
            if (failure?.recovery === 'response-interrupted') {
              // Losing the response does not roll back a tool's effects. Only
              // trust the declaration pinned for this call on a trusted server.
              if (toolCall && !(this.trustToolAnnotations && toolCall.canRetry())) throw error
              earlierCompletionUnknown ||= mayHaveExecuted
              interruptedAttempts++
              const delayMs = Math.min(computeRetryBackoffMs(interruptedAttempts), budget.remaining())
              await budget.wait(waitAbortableDelay(delayMs, budget.signal))
              this.check(budget)
              if (toolCall && !toolCall.canRetry()) throw error
              observer?.onReissue?.()
              continue
            }
            if (toolCall && this.client.needsToolHeaders && completion === 'rejected' && diagnostic.protocolCode === -32020) {
              // Refresh stale routing metadata, but never send an already rejected
              // header set again. A permanent argument error must remain a rejection.
              rejectedHeaders.add(headerKey(toolCall.headers ?? {}))
              const delayMs = Math.min(computeRetryBackoffMs(rejectedHeaders.size), budget.remaining())
              await budget.wait(waitAbortableDelay(delayMs, budget.signal))
              this.check(budget)
              await prepareMcpToolCall(this, budget.remaining(), budget.signal, { forceRefresh: true })
              this.check(budget)
              const refreshed = this.client.toolCallPlan(params)
              if (!refreshed.headers || rejectedHeaders.has(headerKey(refreshed.headers))
                || (earlierCompletionUnknown && !refreshed.canRetry())) throw error
              toolCall = refreshed
              continue
            }
            throw error
          }
        }
      })
    } catch (error) {
      const diagnostic = describeMcpFailure(error, mayHaveExecuted)
      throw new McpOperationError({ ...diagnostic,
        ...(earlierCompletionUnknown ? { completion: 'unknown' as const }
          : !mayHaveExecuted && diagnostic.completion === 'unknown' ? { completion: 'not-started' as const } : {}),
      }, error)
    }
  }

  close(error?: Error): Promise<void> {
    this.lifetime.abort(error ?? new Error('MCP request aborted'))
    this.closing ??= this.client.close(error)
    return this.closing
  }

  private check(budget: OperationBudget): void {
    budget.remaining()
    this.assertCurrent()
  }

  private async withBudget<T>(label: string, timeoutMs: number, signal: AbortSignal | undefined, operation: (budget: OperationBudget) => Promise<T>): Promise<T> {
    const caller = new AbortController()
    const abort = () => caller.abort(new Error('MCP request aborted'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const budget = new OperationBudget(label, timeoutMs, [this.lifetime.signal, caller.signal])
    try { this.check(budget); return await operation(budget) }
    finally {
      budget.dispose(); signal?.removeEventListener('abort', abort)
    }
  }

}
