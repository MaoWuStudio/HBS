// SPDX-License-Identifier: MPL-2.0
import {
  Client,
  isJSONRPCRequest,
  isJSONRPCErrorResponse,
  isJSONRPCResponse,
  isJSONRPCResultResponse,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SUPPORTED_PROTOCOL_VERSIONS,
  type PriorDiscovery,
  type RequestId,
  type StandardSchemaV1,
  type Transport,
} from '@modelcontextprotocol/client'
import { isJsonObject, type JsonObject } from '@hongbaoshu/harness-core'
import { DEFAULT_MCP_STARTUP_TIMEOUT_MS, DEFAULT_MCP_TOOL_TIMEOUT_MS, MCP_PROTOCOL_VERSION, type McpProtocolPolicy } from '@shared/extensions/mcp'
import { buildMcpAppsClientCapabilities } from '@shared/extensions/mcpApps'
import { describeMcpFailure, McpOperationError, McpStdioFrameDroppedError } from './mcp-diagnostics'
import { mcpToolRequestHeaders, readMcpToolHeaders, type McpToolHeader } from './mcp-tool-headers'
import { McpRemoteError } from './mcp-remote-errors'
import { filterMcpCatalogItems, normalizeMcpCatalogResponse } from './mcp-catalog'
import { compileStatelessMcpValidator } from './mcp-schema-validator'

export { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE } from '@shared/extensions/mcp'

type JsonRecord = Record<string, unknown>
type ToolDeclaration = { headers?: McpToolHeader[]; outputSchema?: JsonObject; retryHint: boolean } | 'invalid-header' | 'task-required'
interface ToolCallPlan {
  headers?: Record<string, string>
  outputSchema?: JsonObject
  canRetry: () => boolean
}

function validateToolOutput(schema: JsonObject, result: unknown): void {
  if (result && typeof result === 'object' && 'isError' in result && result.isError === true) return
  if (!result || typeof result !== 'object' || !('structuredContent' in result)) {
    throw new McpOperationError({ kind: 'protocol', message: 'mcp_tool_structured_content_missing', completion: 'completed' })
  }
  let valid: boolean
  try {
    valid = compileStatelessMcpValidator(schema)(result.structuredContent).valid
  } catch {
    throw new McpOperationError({ kind: 'protocol', message: 'mcp_tool_output_schema_invalid', completion: 'completed' })
  }
  if (!valid) throw new McpOperationError({ kind: 'protocol', message: 'mcp_tool_output_schema_mismatch', completion: 'completed' })
}

// Keep HBS's existing discovery/result consumers authoritative. The SDK's
// high-level list methods introduce their own cache, page cap and capability
// short-circuit. This compatibility schema preserves complete result objects.
const rawResultSchema: StandardSchemaV1<unknown, unknown> = {
  '~standard': { version: 1, vendor: 'hbs', validate: (value) => ({ value }) },
}

export interface HostMcpClientOptions {
  protocolPolicy?: McpProtocolPolicy
  transportKind?: 'http' | 'stdio'
  onListChanged?: (kind: 'tools' | 'resources' | 'prompts') => void
  /** Recheck the Host-owned binding before a new stdio request, never for cancellation. */
  assertCurrent?: () => void
}

/** How one request was delivered; only remote modern HTTP recovery reports it. */
export interface McpRequestObserver {
  /** Host-only identity shared by all pages of one tools/list traversal. */
  toolCatalogLoad?: symbol
  /** Host-only payloads are delivered normally, without raw transport diagnostic copies. */
  privateDiagnostics?: boolean
  /** The Host retried a request after losing its response. */
  onReissue?: () => void
}

export type McpClientConnection = Pick<HostMcpClient, 'connect' | 'close' | 'stdout' | 'stderr' | 'catalogExpiresAt' | 'needsToolCatalog' | 'hasFreshToolCatalog'> & {
  request<T = unknown>(method: string, params?: JsonRecord, timeoutMs?: number, signal?: AbortSignal, observer?: McpRequestObserver): Promise<T>
}

/** One protocol owner over Host-owned transports; no SDK process spawning. */
export class HostMcpClient {
  private readonly client: Client
  private readonly requests = new Map<RequestId, AbortController>()
  private readonly requestMethods = new Map<RequestId, string>()
  private readonly stdioFrameWaiters = new Set<AbortController>()
  private readonly protocolErrors = new Map<string, Array<{ code: number; message: string; requestId: RequestId }>>()
  private transportError?: Error
  private failure?: Error
  private closing?: Promise<void>
  private transportClosing?: Promise<void>
  private connecting?: Promise<JsonRecord>
  private closed = false
  private rejectStartup?: (error: Error) => void
  private readonly catalogExpiries = new Map<string, number>()
  private catalogRevision = 0
  private readonly toolDeclarations = new Map<string, ToolDeclaration>()
  private toolCatalogLoaded = false
  private toolCatalogLoad?: { owner?: symbol; cursor?: unknown }
  private readonly probe: { maxRetries: number; timeoutMs?: number } = { maxRetries: 0 }

  constructor(private readonly transport: Transport & { readonly pid?: number; readonly stdout?: string; readonly stderr?: string; protectPrivateDiagnostics?: () => void; allowFrameRecovery?: () => void }, clientName: string, private readonly options: HostMcpClientOptions = {}) {
    if (options.protocolPolicy !== undefined && options.protocolPolicy !== 'auto' && options.protocolPolicy !== MCP_PROTOCOL_VERSION) throw new Error('mcp_protocol_policy_unsupported')
    const listChanged = (kind: 'tools' | 'resources' | 'prompts') => ({
      autoRefresh: false, debounceMs: 0,
      onChanged: () => {
        this.catalogRevision += 1
        this.catalogExpiries.set(`${kind}/list`, 0)
        if (kind === 'tools') this.resetToolCatalog()
        options.onListChanged?.(kind)
      },
    })
    this.client = new Client({ name: clientName, version: '0.1.0' }, {
      capabilities: buildMcpAppsClientCapabilities(),
      versionNegotiation: { mode: options.protocolPolicy === MCP_PROTOCOL_VERSION ? { pin: MCP_PROTOCOL_VERSION } : 'auto', probe: this.probe },
      supportedProtocolVersions: [MCP_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS],
      enforceStrictCapabilities: false,
      inputRequired: { autoFulfill: false },
      ...(options.onListChanged ? { listChanged: { tools: listChanged('tools'), resources: listChanged('resources'), prompts: listChanged('prompts') } } : {}),
    })
    // The binding observes response completion, without owning response IDs or
    // resolving requests itself. The HTTP owner handles modern request recovery;
    // request stream loss is handled by the same remote owner.
    const binding: Transport = {
      // The SDK detects stdio structurally; keep that identity across the Host wrapper.
      ...(options.transportKind === 'stdio' ? { get pid() { return transport.pid }, get stderr() { return transport.stderr } } : {}),
      start: () => transport.start(),
      send: async (message, options) => {
        if (this.closed) throw this.failure ?? new Error('MCP client closed')
        if (isJSONRPCResponse(message) && this.client.getProtocolEra() === 'modern') throw new McpOperationError({ kind: 'protocol', message: 'mcp_client_response_disallowed', completion: 'not-started' })
        if (isJSONRPCRequest(message)) {
          if (this.options.transportKind !== 'http') this.options.assertCurrent?.()
          this.requests.set(message.id, new AbortController())
          this.requestMethods.set(message.id, message.method)
        } else if ('method' in message && message.method === 'notifications/cancelled') {
          const id = message.params?.requestId
          if (typeof id === 'number' || typeof id === 'string') this.finishRequest(id)
          if (this.needsToolHeaders) return
        }
        try {
          await transport.send(message, {
            ...options,
            requestSignal: isJSONRPCRequest(message)
              ? AbortSignal.any([this.requests.get(message.id)!.signal, ...(options?.requestSignal ? [options.requestSignal] : [])])
              : options?.requestSignal,
            onRequestStreamEnd: () => {
              if (isJSONRPCRequest(message) && message.method === 'subscriptions/listen') {
                this.finishRequest(message.id)
                options?.onRequestStreamEnd?.()
                return
              }
              if (isJSONRPCRequest(message) && this.requests.has(message.id)) {
                const failure = this.options.transportKind === 'http'
                  ? new McpRemoteError({ kind: 'transport', message: 'mcp_response_stream_closed', completion: message.method === 'tools/call' || message.method === 'prompts/get' ? 'unknown' : 'not-started' }, 'transient')
                  : new Error('mcp_response_stream_closed')
                void this.close(failure).catch(() => undefined)
              }
            },
          })
        } catch (error) {
          if (isJSONRPCRequest(message)) this.finishRequest(message.id)
          throw error
        }
      },
      close: () => { this.closed = true; return this.closeTransport() },
      get hasPerRequestStream() { return transport.hasPerRequestStream },
      setProtocolVersion: (version) => transport.setProtocolVersion?.(version),
      setSupportedProtocolVersions: (versions) => transport.setSupportedProtocolVersions?.(versions),
    }
    transport.onmessage = (message, extra) => {
      if (isJSONRPCErrorResponse(message) && message.id !== undefined) {
        const method = this.requestMethods.get(message.id)
        if (method) this.protocolErrors.set(method, [...this.protocolErrors.get(method) ?? [], { code: message.error.code, message: message.error.message, requestId: message.id }])
      }
      binding.onmessage?.(isJSONRPCResultResponse(message)
        ? { ...message, result: normalizeMcpCatalogResponse(this.requestMethods.get(message.id), message.result) }
        : message, extra)
      if (isJSONRPCResponse(message) && message.id !== undefined) this.finishRequest(message.id)
    }
    transport.onerror = (error) => {
      if (error instanceof McpStdioFrameDroppedError) {
        // Oversized lines cannot be parsed for a request ID. Settle any
        // in-flight requests without attributing a result or replaying them.
        for (const request of this.stdioFrameWaiters) request.abort(error)
        return
      }
      this.transportError = error
      binding.onerror?.(error)
    }
    transport.onclose = () => {
      const wasLocallyClosed = this.closed
      this.closed = true
      for (const id of this.requests.keys()) this.finishRequest(id)
      if (!wasLocallyClosed || this.failure || this.transportError) {
        this.rejectStartup?.(this.failure ?? this.transportError ?? new Error('MCP connection closed'))
      }
      binding.onclose?.()
    }
    this.binding = binding
  }

  private readonly binding: Transport
  private finishRequest(id: RequestId): void {
    const controller = this.requests.get(id)
    this.requests.delete(id)
    this.requestMethods.delete(id)
    controller?.abort()
  }
  get stdout(): string { return this.transport.stdout ?? '' }
  get stderr(): string { return this.transport.stderr ?? '' }
  get isClosed(): boolean { return this.closed }
  get catalogExpiresAt(): number | undefined { return this.catalogExpiries.size ? Math.min(...this.catalogExpiries.values()) : undefined }
  get needsToolHeaders(): boolean { return this.options.transportKind === 'http' && this.client.getProtocolEra() === 'modern' }
  get needsToolCatalog(): boolean {
    const version = this.client.getNegotiatedProtocolVersion()
    return this.needsToolHeaders || Boolean(this.client.getServerCapabilities()?.tools && version && version >= '2025-06-18')
  }
  get hasFreshToolCatalog(): boolean {
    if (!this.toolCatalogLoaded) return false
    const toolsExpiry = this.catalogExpiries.get('tools/list')
    return toolsExpiry === undefined || toolsExpiry > Date.now()
  }

  /** Pin the declaration at dispatch, even if the catalog changes while the request is in flight. */
  toolCallPlan(params?: JsonRecord): ToolCallPlan {
    const name = typeof params?.name === 'string' ? params.name : undefined
    const tool = name !== undefined ? this.toolDeclarations.get(name) : undefined
    if (tool === 'task-required') throw new McpOperationError({ kind: 'unsupported-interaction', message: 'mcp_task_required_unsupported', completion: 'not-started' })
    if (tool === 'invalid-header') throw new McpOperationError({ kind: 'protocol', message: 'mcp_tool_header_declaration_invalid', completion: 'not-started' })
    const retryHint = this.toolCatalogLoaded && tool?.retryHint === true
    return {
      headers: tool?.headers && mcpToolRequestHeaders(tool.headers, params?.arguments),
      outputSchema: tool?.outputSchema,
      // A concurrent refresh may revoke a hint, never grant it retroactively.
      canRetry: () => {
        if (!retryHint || !this.toolCatalogLoaded || name === undefined || name !== params?.name) return false
        const current = this.toolDeclarations.get(name)
        return typeof current === 'object' && current.retryHint
      },
    }
  }

  private resetToolCatalog(): void {
    this.toolCatalogLoad = undefined
    this.toolDeclarations.clear()
    this.toolCatalogLoaded = false
  }

  private recordTools(items: unknown[], declarations: Map<string, ToolDeclaration>): unknown[] {
    const tasks: unknown = this.client.getServerCapabilities()?.tasks
    const requests = isJsonObject(tasks) && tasks.requests
    const tools = isJsonObject(requests) && requests.tools
    const legacyTasks = this.client.getNegotiatedProtocolVersion() === '2025-11-25' && isJsonObject(tools) && isJsonObject(tools.call)
    return filterMcpCatalogItems(items, item => {
      if (!item || typeof item !== 'object' || !('name' in item) || typeof item.name !== 'string') return true
      const tool: JsonRecord = item
      if (legacyTasks && isJsonObject(tool.execution) && tool.execution.taskSupport === 'required') {
        declarations.set(item.name, 'task-required')
        return 'unsupported'
      }
      try {
        const hints = isJsonObject(tool.annotations) ? tool.annotations : undefined
        declarations.set(item.name, {
          headers: this.needsToolHeaders ? readMcpToolHeaders(tool.inputSchema) : undefined,
          outputSchema: isJsonObject(tool.outputSchema) ? tool.outputSchema : undefined,
          // Duplicate names (including across pages) are ambiguous for retries.
          retryHint: !declarations.has(item.name)
            && (hints?.readOnlyHint === true ? hints.destructiveHint !== true : hints?.idempotentHint === true),
        })
        return true
      } catch {
        declarations.set(item.name, 'invalid-header')
        console.warn(`[MCP] Excluded tool ${JSON.stringify(item.name)}: mcp_tool_header_declaration_invalid`)
        return false
      }
    })
  }

  connect(timeoutMs = DEFAULT_MCP_STARTUP_TIMEOUT_MS, signal?: AbortSignal, prior?: PriorDiscovery, reissuedProbeTimeoutMs?: number): Promise<JsonRecord> {
    this.connecting ??= this.discover(timeoutMs, signal, prior, reissuedProbeTimeoutMs)
    return this.connecting
  }

  private async discover(timeoutMs: number, signal?: AbortSignal, prior?: PriorDiscovery, reissuedProbeTimeoutMs?: number): Promise<JsonRecord> {
    if (this.closed) throw this.failure ?? new Error('MCP client closed')
    if (signal?.aborted) throw new Error('MCP request aborted')
    // Cap stdio server/discover probe at 3s (while honoring smaller test timeouts)
    // so silent 2024/2025 stdio servers fall back to initialize promptly instead of hanging 60s.
    this.probe.timeoutMs = reissuedProbeTimeoutMs
      ?? (this.options.transportKind === 'stdio' ? Math.min(timeoutMs, 3_000) : undefined)
    const controller = new AbortController()
    // The SDK owns each probe/handshake timeout. A separate total deadline would
    // preempt its normal stdio timeout-to-legacy fallback.
    const abort = () => controller.abort(new Error('MCP request aborted'))
    signal?.addEventListener('abort', abort, { once: true })
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        const error = controller.signal.reason as Error
        void this.close(error).catch(() => undefined)
        reject(error)
      }, { once: true })
    })
    const disconnected = new Promise<never>((_, reject) => { this.rejectStartup = reject })
    try {
      if (signal?.aborted) abort()
      await Promise.race([this.client.connect(this.binding, { timeout: timeoutMs, signal: controller.signal, prior }), cancelled, disconnected])
      this.transport.allowFrameRecovery?.()
      const discovery = this.client.getDiscoverResult()
      void this.client.autoOpenedSubscription?.closed.then(reason => {
        if (reason === 'local' || this.closed) return
        this.catalogRevision += 1
        const caps = this.client.getServerCapabilities()
        for (const kind of ['tools', 'resources', 'prompts'] as const) {
          const method = `${kind}/list`
          if (caps?.[kind] || this.catalogExpiries.has(method)) {
            this.catalogExpiries.set(method, 0)
          }
        }
        this.resetToolCatalog()
        for (const kind of ['tools', 'resources', 'prompts'] as const) {
          if (caps?.[kind]) this.options.onListChanged?.(kind)
        }
      })
      const serverInfo = this.client.getServerVersion()
      return { ...discovery, protocolVersion: this.client.getNegotiatedProtocolVersion(), ...(serverInfo ? { serverInfo } : {}),
        capabilities: this.client.getServerCapabilities(), instructions: this.client.getInstructions() }
    } catch (error) {
      throw this.operationError(error, 'server/discover', timeoutMs, signal)
    } finally {
      this.rejectStartup = undefined
      signal?.removeEventListener('abort', abort)
    }
  }

  async request<T = unknown>(
    method: string, params?: JsonRecord, timeoutMs = DEFAULT_MCP_TOOL_TIMEOUT_MS,
    signal?: AbortSignal, observer?: McpRequestObserver, pinnedToolCall?: ToolCallPlan,
  ): Promise<T> {
    if (method === 'initialize' || method === 'notifications/initialized') throw new McpOperationError({ kind: 'protocol', message: 'MCP initialization is owned by connect().', completion: 'not-started' })
    const unavailable = this.failure ?? (this.closed ? this.transportError ?? new Error('MCP client closed') : undefined)
      ?? (signal?.aborted ? new Error('MCP request aborted') : undefined)
    if (unavailable) throw new McpOperationError({ ...describeMcpFailure(unavailable), completion: 'not-started' }, unavailable)
    if (observer?.privateDiagnostics) this.transport.protectPrivateDiagnostics?.()
    const frame = this.transport.allowFrameRecovery ? new AbortController() : undefined
    if (frame) this.stdioFrameWaiters.add(frame)
    const requestSignal = frame ? signal ? AbortSignal.any([signal, frame.signal]) : frame.signal : signal
    try {
      if (method === 'tools/list' && params?.cursor === undefined) {
        this.resetToolCatalog()
        this.toolCatalogLoad = { owner: observer?.toolCatalogLoad }
      }
      const load = this.toolCatalogLoad
      const revision = this.catalogRevision
      const call = method === 'tools/call' ? pinnedToolCall ?? this.toolCallPlan(params) : undefined
      const result = await this.client.request({ method, ...(params ? { params } : {}) }, rawResultSchema, {
        timeout: timeoutMs, signal: requestSignal, headers: call?.headers,
      })
      if (call?.outputSchema) validateToolOutput(call.outputSchema, result)
      if (method === 'tools/list' && result && typeof result === 'object' && 'tools' in result && Array.isArray(result.tools)) {
        // A stale page still belongs to its caller, but can neither add hints
        // to a different listing nor mark an invalidated catalog complete.
        if (!load || load !== this.toolCatalogLoad || load.owner !== observer?.toolCatalogLoad || load.cursor !== params?.cursor) {
          result.tools = this.recordTools(result.tools, new Map())
          return result as T
        }
        result.tools = this.recordTools(result.tools, this.toolDeclarations)
        if (!('nextCursor' in result) || result.nextCursor === undefined || result.nextCursor === null) {
          this.toolCatalogLoad = undefined
          this.toolCatalogLoaded = revision === this.catalogRevision
        } else load.cursor = result.nextCursor
      }
      if (['tools/list', 'resources/list', 'prompts/list'].includes(method)) {
        const ttl = result && typeof result === 'object' ? (result as JsonRecord).ttlMs : undefined
        if (ttl === undefined) {
          if (params?.cursor === undefined && revision === this.catalogRevision) this.catalogExpiries.delete(method)
        } else {
          const expires = revision === this.catalogRevision ? Date.now() + (typeof ttl === 'number' && Number.isFinite(ttl) ? Math.max(0, ttl) : 0) : 0
          this.catalogExpiries.set(method, params?.cursor === undefined ? expires : Math.min(this.catalogExpiries.get(method) ?? Infinity, expires))
        }
      }
      return result as T
    } catch (error) {
      if (!signal?.aborted && frame?.signal.aborted) throw frame.signal.reason
      throw this.operationError(error, method, timeoutMs, signal)
    } finally {
      if (frame) this.stdioFrameWaiters.delete(frame)
    }
  }

  close(error?: Error): Promise<void> {
    if (error) this.failure ??= error
    this.closed = true
    // Negotiation temporarily owns the transport before SDK Client.connect
    // attaches it, so also close that channel on cancellation/timeout.
    this.closing ??= Promise.all([this.client.close(), this.closeTransport()]).then(() => undefined)
    return this.closing
  }

  private closeTransport(): Promise<void> {
    this.transportClosing ??= this.transport.close()
    return this.transportClosing
  }

  private operationError(error: unknown, method: string, timeoutMs: number, signal?: AbortSignal): Error {
    if (signal?.aborted) return new Error('MCP request aborted', { cause: error })
    if (this.failure) return this.failure
    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return new Error(`${method} timed out after ${timeoutMs}ms`, { cause: error })
    if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed && this.transportError) return this.transportError
    if (error instanceof SdkError && error.code === SdkErrorCode.UnsupportedResultType
      && error.data && typeof error.data === 'object' && 'resultType' in error.data && error.data.resultType === 'input_required') {
      return new McpOperationError({ kind: 'unsupported-interaction', message: 'mcp_input_required_unsupported',
        completion: method === 'tools/call' ? 'unknown' : 'not-started' })
    }
    if (error instanceof ProtocolError) {
      const pending = this.protocolErrors.get(method) ?? []
      const matching = pending.filter(response => response.code === error.code && error.message.includes(response.message))
      this.protocolErrors.set(method, pending.filter(response => !matching.includes(response)))
      return new McpOperationError({ ...describeMcpFailure(error, method === 'tools/call' || method === 'prompts/get'),
        ...(matching.length === 1 ? { requestId: matching[0].requestId } : {}) }, error)
    }
    return error instanceof Error ? error : new Error(String(error))
  }
}
