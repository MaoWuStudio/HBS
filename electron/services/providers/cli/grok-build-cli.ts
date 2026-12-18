// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { isDeepStrictEqual } from 'node:util'
import { cloneFrozenJsonValue, iterateJson, type JsonObject } from '@hongbaoshu/harness-core'
import type {
  AIProvider,
  ChatChunk,
  ChatParams,
  ProviderSessionState,
} from '../../ai/types'
import { revalidateExternalAgentMainWorkspaceBinding } from '../../ai/external-agent-workspace-binding'
import { isProviderNativeToolsDisabled } from '../../ai/provider-native-tool-policy'
import {
  appendCappedStderr,
  resolveCliSpawnCommand,
  resolveExplicitCliTimeoutMs,
  scheduleExplicitCliTimeout,
  terminateChildProcess,
} from './process-utils'
import { readGrokBuildRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import { createRuntimeProcessLocaleGuard } from './runtime-locale-guard-port'
import { resolveHostBoundCliWorkingDirectory } from './host-managed-runtime'
import {
  grokBuildSessionUpdateEnvelope,
  GrokBuildUsageTracker,
} from './grok-build-usage'

type JsonRecord = Record<string, unknown>
type ProtocolId = string | number

interface ProtocolRequest {
  jsonrpc: '2.0'
  id: ProtocolId
  method: string
  params?: JsonRecord
}

interface ProtocolNotification {
  jsonrpc: '2.0'
  method: string
  params?: JsonRecord
}

interface ProtocolResponse {
  jsonrpc: '2.0'
  id: ProtocolId
  result?: unknown
  error?: {
    code?: number
    message?: string
    data?: unknown
  }
}

interface ObservedToolCall {
  sourceCallId: unknown
  action: Readonly<JsonRecord>
  rawOutput?: unknown
  resultEmitted: boolean
}

interface PendingToolPermission {
  callId: string
  action: Readonly<JsonRecord>
  controller: AbortController
  responseQueued: boolean
}

interface ActiveTurn {
  proc: ChildProcess
  transport: GrokAcpTransport
  queue: AsyncChunkQueue
  hostSessionId?: string
  workspacePath: string
  workspaceBinding: ChatParams['hostWorkspaceBinding']
  nativeToolsDisabled: boolean
  acpSessionId: string | null
  promptInFlight: boolean
  seenPermissionRequests: Set<ProtocolId>
  lastPermissionActions: Map<string, Readonly<JsonRecord>>
  pendingPermissions: Map<ProtocolId, PendingToolPermission>
  includeThinking: boolean
  observedTools: Map<string, ObservedToolCall>
  usageTracker: GrokBuildUsageTracker
  stopRequested: boolean
  timedOut: boolean
  finished: boolean
  timeoutMs: number | null
  timeoutHandle: NodeJS.Timeout | null
  forceStopHandle: NodeJS.Timeout | null
}

export interface GrokBuildCliProviderOptions {
  timeoutMs?: number
  cancelGraceMs?: number
  requestToolPermission?: GrokBuildToolPermissionRequester
}

export type GrokBuildToolPermissionRequester = (input: Readonly<{
  sessionId: string
  workspacePath: string
  toolCall: Readonly<Record<string, unknown>>
  signal: AbortSignal
}>) => Promise<'allow_once' | 'reject' | 'cancelled'>

const GROK_PROVIDER_NAME = 'grok-build-cli'
const GROK_ACP_CLIENT_VERSION = '0.1.0'
const GROK_CANCEL_GRACE_MS = 1_000
function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isProtocolId(value: unknown): value is ProtocolId {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function boundedText(value: unknown, maxChars?: number): string | undefined {
  if (typeof value !== 'string') return undefined
  if (maxChars === undefined || value.length <= maxChars) return value
  const marker = '\n[provider value truncated]'
  return `${value.slice(0, Math.max(0, maxChars - marker.length))}${marker}`
}

function boundedValue(value: unknown): unknown {
  if (typeof value === 'string') return value
  if (value === undefined) return null
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return null
    return value
  } catch {
    return {
      truncated: true,
      preview: '[provider value could not be serialized]',
    }
  }
}

function boundedArguments(value: unknown): JsonRecord {
  const bounded = boundedValue(value)
  return isRecord(bounded) ? bounded : { value: bounded }
}

function extractContentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (isRecord(value)) return typeof value.text === 'string' ? value.text : undefined
  if (!Array.isArray(value)) return undefined
  const text = value
    .flatMap((item) => {
      if (typeof item === 'string') return [item]
      if (isRecord(item) && typeof item.text === 'string') return [item.text]
      return []
    })
    .join('')
  return text || undefined
}

function providerToolName(toolCall: JsonRecord): string | undefined {
  const meta = isRecord(toolCall._meta) ? toolCall._meta : null
  const descriptor = meta && isRecord(meta['x.ai/tool']) ? meta['x.ai/tool'] : null
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) return toolCall.name
  return typeof descriptor?.name === 'string' && descriptor.name.trim() ? descriptor.name : undefined
}

function observedToolName(tool: ObservedToolCall): string {
  return boundedText(tool.action.name ?? tool.action.title, 256)?.trim() || 'grok_native_tool'
}

function observedToolCallChunk(callId: string, tool: ObservedToolCall): ChatChunk {
  const args = boundedArguments(tool.action.rawInput)
  return {
    type: 'tool_call',
    content: '',
    callId,
    toolName: observedToolName(tool),
    arguments: args,
    argumentsJson: JSON.stringify(args),
    executionProvenance: 'provider_observed',
    providerName: GROK_PROVIDER_NAME,
  }
}

function oneTimePermissionOptions(options: unknown): { allow?: string; reject?: string } {
  if (!Array.isArray(options)) return {}
  const optionIds = new Set<string>()
  const selected: { allow?: string; reject?: string } = {}
  for (const option of options) {
    if (!isRecord(option) || typeof option.optionId !== 'string'
      || !option.optionId.trim() || optionIds.has(option.optionId)) return {}
    optionIds.add(option.optionId)
    // Grok advertises this mode-change affordance as allow_once for its TUI.
    if (option.optionId === 'enable-always-approve') continue
    const key = option.kind === 'allow_once' ? 'allow' : option.kind === 'reject_once' ? 'reject' : null
    if (!key) continue
    if (selected[key] !== undefined) return {}
    selected[key] = option.optionId
  }
  return selected
}

function updateToolAction(previous: Readonly<JsonRecord> | undefined, update: JsonRecord): JsonRecord {
  const action = { ...previous }
  for (const field of ['title', 'kind', 'locations', 'rawInput', 'content'] as const) {
    if (update[field] != null) action[field] = update[field]
  }
  const name = providerToolName(update)
  if (name) action.name = name
  return action
}

function describesToolAction(action: Readonly<JsonRecord>): boolean {
  const { rawInput, locations } = action
  const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  const hasInvocation = (value: unknown) => hasText(value) || (Array.isArray(value) && hasText(value[0]))
  if (action.kind === 'execute') {
    return hasInvocation(rawInput) || (isRecord(rawInput)
      && ['command', 'cmd', 'argv', 'script', 'code'].some(key => hasInvocation(rawInput[key])))
  }
  return hasText(rawInput)
    || (Array.isArray(rawInput) && rawInput.length > 0)
    || (isRecord(rawInput) && Object.keys(rawInput).length > 0)
    || (Array.isArray(locations) && locations.length > 0 && locations.every(location =>
      isRecord(location) && typeof location.path === 'string' && location.path.trim()))
}

function sameToolPermissionValue(left: unknown, right: unknown): boolean {
  try {
    return isDeepStrictEqual(left, right)
  } catch {
    return false
  }
}

function respondToToolPermission(turn: ActiveTurn, id: ProtocolId, option?: string | (() => string | undefined)) {
  turn.transport.respond(id, () => {
    const optionId = typeof option === 'function' ? option() : option
    return { outcome: optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } }
  })
}

function cancelPendingToolPermission(turn: ActiveTurn, id: ProtocolId) {
  const pending = turn.pendingPermissions.get(id)
  if (!pending) return
  turn.pendingPermissions.delete(id)
  pending.controller.abort()
  if (!pending.responseQueued) respondToToolPermission(turn, id)
}

function providerToolCallId(toolCall: JsonRecord): string | null {
  const value = toolCall.toolCallId
  if (typeof value === 'string' && value.trim()) return boundedText(value, 4_096) ?? null
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

function isTerminalToolStatus(status: unknown): boolean {
  return status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'rejected'
}

function redactDiagnostic(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(xai-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/((?:api[_ -]?key|authorization|token)\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .trim()
}

class AsyncChunkQueue {
  private readonly items: ChatChunk[] = []
  private readonly waiters: Array<(chunk: ChatChunk | null) => void> = []
  private closed = false

  push(chunk: ChatChunk) {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter(chunk)
      return
    }
    this.items.push(chunk)
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter(null)
  }

  async *iterate(): AsyncGenerator<ChatChunk> {
    while (true) {
      const queued = this.items.shift()
      if (queued) {
        yield queued
        continue
      }
      if (this.closed) return
      const next = await new Promise<ChatChunk | null>((resolve) => this.waiters.push(resolve))
      if (!next) return
      yield next
    }
  }
}

class GrokAcpTransport {
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly writeController = new AbortController()
  private stdoutBuffer = ''
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private requestCounter = 0
  private closed = false
  private readonly pendingResponses = new Map<string, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  constructor(
    private readonly proc: ChildProcess,
    private readonly hooks: {
      onNotification: (message: ProtocolNotification) => void
      onServerRequest: (message: ProtocolRequest) => Promise<void> | void
      onProtocolFatal: (error: Error) => void
    },
  ) {
    this.proc.stdout?.on('data', (chunk: Buffer | string) => {
      this.consumeStdout(typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk))
    })
    this.proc.stdout?.on('end', () => {
      this.consumeStdout(this.stdoutDecoder.end())
      const finalLine = this.stdoutBuffer.trim()
      this.stdoutBuffer = ''
      if (finalLine && !this.closed) this.handleLine(finalLine)
    })
    this.proc.on('close', () => this.close(new Error('Grok Build ACP process closed')))
    this.proc.on('error', (error) => {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    })
    const stdin = this.proc.stdin as (NodeJS.WritableStream & {
      on?: (event: string, listener: (error: Error) => void) => void
    }) | null
    stdin?.on?.('error', (error) => {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    })
  }

  async request<T = unknown>(method: string, params?: JsonRecord, onSettled?: () => void): Promise<T> {
    const id = `hbs-grok-${method}-${++this.requestCounter}`
    return await new Promise<T>((resolve, reject) => {
      this.pendingResponses.set(id, {
        resolve: (value) => {
          onSettled?.()
          resolve(value as T)
        },
        reject: (error) => {
          onSettled?.()
          reject(error)
        },
      })
      const error = this.write({
        jsonrpc: '2.0',
        id,
        method,
        ...(params ? { params } : {}),
      })
      if (error) this.fail(error)
    })
  }

  notify(method: string, params?: JsonRecord) {
    const error = this.write({
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    })
    if (error) this.fail(error)
  }

  respond(id: ProtocolId, resolveResult: () => unknown) {
    const error = this.write(() => ({ jsonrpc: '2.0', id, result: resolveResult() }))
    if (error) this.fail(error)
  }

  respondError(id: ProtocolId, code: number, message: string) {
    const error = this.write({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    })
    if (error) this.fail(error)
  }

  close(error = new Error('Grok Build ACP transport closed')) {
    if (this.closed) return
    this.closed = true
    this.writeController.abort(error)
    for (const [id, pending] of this.pendingResponses) {
      this.pendingResponses.delete(id)
      pending.reject(error)
    }
  }

  private write(message: JsonRecord | (() => JsonRecord)): Error | null {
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
      return new Error('Grok Build ACP stdin is not writable')
    }
    try {
      const snapshot = typeof message === 'function' ? message : cloneFrozenJsonValue(message as JsonObject)
      this.writeQueue = this.writeQueue.then(async () => {
        if (this.closed) throw new Error('Grok Build ACP transport closed before the frame was written')
        if (typeof snapshot === 'function') {
          // A permission can go stale while an earlier frame is backpressured.
          // Evaluate it at the queue head and submit the whole reply in one write.
          await this.writeChunk(stdin, `${JSON.stringify(snapshot())}\n`)
          return
        }
        let buffered = ''
        for (const chunk of iterateJson(snapshot)) {
          if (this.closed) throw new Error('Grok Build ACP transport closed before the frame was written')
          buffered += chunk
          // A bounded send buffer, never a document-size or frame-size limit.
          if (buffered.length >= 16 * 1024) {
            await this.writeChunk(stdin, buffered)
            buffered = ''
          }
        }
        await this.writeChunk(stdin, `${buffered}\n`)
      }).catch((error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))))
      return null
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error))
    }
  }

  private async writeChunk(stdin: NodeJS.WritableStream, chunk: string): Promise<void> {
    const signal = this.writeController.signal
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error('Grok Build ACP transport closed'))
      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error); else resolve()
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      try { stdin.write(chunk, (error?: Error | null) => finish(error)) } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
    })
  }

  private consumeStdout(chunk: string) {
    if (this.closed) return
    this.stdoutBuffer += chunk
    while (true) {
      const newlineIndex = this.stdoutBuffer.indexOf('\n')
      if (newlineIndex < 0) return
      const line = this.stdoutBuffer.slice(0, newlineIndex)
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      const trimmed = line.trim()
      if (!trimmed) continue
      this.handleLine(trimmed)
    }
  }

  private handleLine(line: string) {
    let message: ProtocolRequest | ProtocolNotification | ProtocolResponse
    try {
      message = JSON.parse(line) as ProtocolRequest | ProtocolNotification | ProtocolResponse
    } catch {
      this.fail(new Error('Grok Build ACP emitted malformed JSONL'))
      return
    }
    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      this.fail(new Error('Grok Build ACP emitted an invalid JSON-RPC 2.0 message'))
      return
    }
    if ('method' in message && typeof message.method === 'string') {
      if (isProtocolId((message as ProtocolRequest).id)) {
        void Promise.resolve(this.hooks.onServerRequest(message as ProtocolRequest))
          .catch(() => this.respondError((message as ProtocolRequest).id, -32603, 'Server request handling failed'))
      } else {
        this.hooks.onNotification(message as ProtocolNotification)
      }
      return
    }
    if (!isProtocolId((message as ProtocolResponse).id)) return
    const response = message as ProtocolResponse
    if (typeof response.id !== 'string') return
    const pending = this.pendingResponses.get(response.id)
    if (!pending) return
    this.pendingResponses.delete(response.id)
    if (response.error) {
      pending.reject(new Error(
        boundedText(response.error.message, 1_024) || 'Grok Build ACP request failed',
      ))
    } else {
      pending.resolve(response.result)
    }
  }

  private fail(error: Error) {
    if (this.closed) return
    this.close(error)
    this.hooks.onProtocolFatal(error)
  }
}

export class GrokBuildCliProvider implements AIProvider {
  readonly name = GROK_PROVIDER_NAME
  readonly contextHistoryOwnership = 'provider_thread' as const
  private readonly model?: string
  private readonly options: GrokBuildCliProviderOptions
  private activeTurn: ActiveTurn | null = null
  private acpSessionId: string | null = null
  private workspacePath: string | null = null
  private systemPromptFingerprint: string | null = null

  constructor(model?: string, options: GrokBuildCliProviderOptions = {}) {
    this.model = model
    this.options = options
  }

  async *sendMessage(params: ChatParams): AsyncGenerator<ChatChunk> {
    if (this.activeTurn) {
      yield { type: 'error', content: 'Grok Build CLI 当前仍在处理上一条消息' }
      return
    }
    if (params.signal?.aborted) {
      yield { type: 'done', content: '' }
      return
    }

    const queue = new AsyncChunkQueue()
    void this.runTurn(params, queue)
    yield* queue.iterate()
  }

  stop(sessionId?: string) {
    const turn = this.activeTurn
    if (!turn) return
    if (sessionId && turn.hostSessionId && sessionId !== turn.hostSessionId) return
    this.requestCancellation(turn, false)
  }

  destroy() {
    this.stop()
  }

  getSessionState(): ProviderSessionState | null {
    if (!this.acpSessionId) return null
    return {
      provider: this.name,
      backendType: 'grok_build',
      model: this.model,
      resumeToken: this.acpSessionId,
      ...(this.workspacePath ? { workspacePath: this.workspacePath } : {}),
      ...(this.systemPromptFingerprint
        ? { systemPromptFingerprint: this.systemPromptFingerprint }
        : {}),
    }
  }

  restoreSessionState(state: ProviderSessionState | null) {
    if (
      !state
      || state.provider !== this.name
      || (state.backendType !== undefined && state.backendType !== 'grok_build')
      || (
        this.model !== undefined
        && state.model !== undefined
        && state.model.trim() !== this.model.trim()
      )
      || typeof state.resumeToken !== 'string'
      || !state.resumeToken.trim()
    ) {
      return
    }
    this.acpSessionId = state.resumeToken
    this.workspacePath = typeof state.workspacePath === 'string' ? state.workspacePath : null
    this.systemPromptFingerprint = typeof state.systemPromptFingerprint === 'string'
      ? state.systemPromptFingerprint
      : null
  }

  private async runTurn(params: ChatParams, queue: AsyncChunkQueue) {
    let cwd: string
    try {
      cwd = resolveHostBoundCliWorkingDirectory(params)
    } catch (error) {
      queue.push({ type: 'error', content: this.errorMessage(error) })
      queue.push({ type: 'done', content: '' })
      queue.close()
      return
    }
    const requestedModel = params.model?.trim() || this.model?.trim()
    const systemPromptFingerprint = this.fingerprintSystemPrompt(params.systemPrompt)
    const timeoutMs = resolveExplicitCliTimeoutMs(
      readGrokBuildRuntimeConfig(params.externalAgentConfig)?.timeoutMs ?? this.options.timeoutMs,
    )
    const sameWorkspace = (left: string, right: string) => {
      const normalizedLeft = path.resolve(left)
      const normalizedRight = path.resolve(right)
      return process.platform === 'win32'
        ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
        : normalizedLeft === normalizedRight
    }
    const canResume = Boolean(
      this.acpSessionId
      && (!this.workspacePath || sameWorkspace(this.workspacePath, cwd))
      && this.systemPromptFingerprint === systemPromptFingerprint
    )
    const args = ['agent', ...(requestedModel ? ['--model', requestedModel] : []), 'stdio']
    const invocation = resolveCliSpawnCommand('grok', args)
    let localeGuard: ReturnType<typeof createRuntimeProcessLocaleGuard>
    let proc: ChildProcess

    try {
      cwd = resolveHostBoundCliWorkingDirectory(params)
      localeGuard = createRuntimeProcessLocaleGuard({ env: { ...process.env }, inheritProcessEnv: false })
      proc = spawn(invocation.command, invocation.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        cwd,
        env: localeGuard.env,
      })
    } catch (error) {
      queue.push({ type: 'error', content: this.errorMessage(error) })
      queue.push({ type: 'done', content: '' })
      queue.close()
      return
    }

    let stderr = ''
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendCappedStderr(stderr, chunk)
    })

    let turn: ActiveTurn
    const transport = new GrokAcpTransport(proc, {
      onNotification: (message) => this.handleNotification(turn, message),
      onServerRequest: (message) => this.handleServerRequest(turn, message),
      onProtocolFatal: () => {
        // Pending requests are rejected by the transport and settle runTurn.
      },
    })
    turn = {
      proc,
      transport,
      queue,
      hostSessionId: params.sessionId,
      workspacePath: cwd,
      workspaceBinding: params.hostWorkspaceBinding,
      nativeToolsDisabled: isProviderNativeToolsDisabled(params.hostProviderNativeToolPolicy),
      acpSessionId: null,
      promptInFlight: false,
      seenPermissionRequests: new Set(),
      lastPermissionActions: new Map(),
      pendingPermissions: new Map(),
      includeThinking: params.reasoningConfig?.enabled !== false,
      observedTools: new Map(),
      usageTracker: new GrokBuildUsageTracker(),
      stopRequested: false,
      timedOut: false,
      finished: false,
      timeoutMs,
      timeoutHandle: null,
      forceStopHandle: null,
    }
    this.activeTurn = turn
    let providerSessionPrepared = false
    let providerPromptConfirmed = false
    const revokeUnconfirmedProviderSession = () => {
      this.acpSessionId = null
      this.workspacePath = null
      this.systemPromptFingerprint = null
    }

    const abortHandler = () => this.requestCancellation(turn, false)
    params.signal?.addEventListener('abort', abortHandler, { once: true })
    turn.timeoutHandle = scheduleExplicitCliTimeout(
      timeoutMs,
      () => this.requestCancellation(turn, true),
    )

    try {
      const initializeResult = await transport.request<JsonRecord>('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
        clientInfo: {
          name: 'hongbaoshu',
          version: GROK_ACP_CLIENT_VERSION,
        },
        _meta: {
          clientType: 'hongbaoshu',
          clientIdentifier: 'hongbaoshu',
          startupHints: {
            nonInteractive: true,
            skipGitStatus: true,
            skipProjectLayout: true,
          },
        },
      })
      const initializeMeta = isRecord(initializeResult?._meta) ? initializeResult._meta : null
      const defaultAuthMethodId = typeof initializeMeta?.defaultAuthMethodId === 'string'
        ? initializeMeta.defaultAuthMethodId
        : null
      if (
        defaultAuthMethodId === 'grok.com'
        || defaultAuthMethodId === 'oidc'
        || defaultAuthMethodId === 'grok.com/oidc'
      ) {
        throw new Error('Grok Build CLI 需要交互式登录；请先在终端运行 `grok login`')
      }
      if (defaultAuthMethodId === 'xai.api_key' || defaultAuthMethodId === 'cached_token') {
        await transport.request('authenticate', {
          methodId: defaultAuthMethodId,
          _meta: { headless: true },
        })
      } else if (defaultAuthMethodId) {
        throw new Error(`Grok Build CLI 不支持无交互认证方式: ${boundedText(defaultAuthMethodId, 128)}`)
      }

      if (turn.stopRequested) {
        this.completeTurn(turn, [])
        return
      }

      let sessionId: string | null = null
      let resumedExistingSession = false
      let resumedModelId: string | undefined
      if (canResume && this.acpSessionId) {
        sessionId = this.acpSessionId
        try {
          const loadResult = await transport.request<JsonRecord>('session/load', {
            sessionId,
            cwd,
            mcpServers: [],
            _meta: {
              noReplay: true,
              clientIdentifier: 'hongbaoshu',
            },
          })
          const loadedModels = isRecord(loadResult?.models) ? loadResult.models : null
          resumedModelId = typeof loadedModels?.currentModelId === 'string'
            ? loadedModels.currentModelId.trim() || undefined
            : undefined
          if (!requestedModel && params.reasoningConfig && !resumedModelId) {
            throw new Error(
              'Grok Build ACP session/load did not report the current model for reasoning synchronization',
            )
          }
          resumedExistingSession = true
        } catch (error) {
          // Persisted ACP session identifiers are provider-local capabilities and
          // can expire independently of HBS's canonical SQLite history. Revoke
          // the stale capability and bootstrap a fresh provider thread below.
          this.acpSessionId = null
          this.workspacePath = null
          this.systemPromptFingerprint = null
          sessionId = null
          if (turn.stopRequested || turn.timedOut) throw error
        }
      }
      if (!resumedExistingSession) {
        const modelState = isRecord(initializeMeta?.modelState)
          ? initializeMeta.modelState
          : null
        const currentModelId = typeof modelState?.currentModelId === 'string'
          ? modelState.currentModelId
          : undefined
        const reasoningEffort = this.reasoningEffort(params)
        const initialModelId = requestedModel ?? currentModelId
        const sessionResult = await transport.request<JsonRecord>('session/new', {
          cwd,
          mcpServers: [],
          _meta: {
            ...(initialModelId === undefined ? {} : { modelId: initialModelId }),
            clientIdentifier: 'hongbaoshu',
            ...(!requestedModel && reasoningEffort ? { reasoningEffort } : {}),
          },
        })
        if (typeof sessionResult?.sessionId !== 'string' || !sessionResult.sessionId.trim()) {
          throw new Error('Grok Build ACP session/new did not return a sessionId')
        }
        sessionId = sessionResult.sessionId
      }
      turn.acpSessionId = sessionId
      providerSessionPrepared = true

      if (requestedModel) {
        const reasoningEffort = this.reasoningEffort(params)
        await transport.request('session/set_model', {
          sessionId,
          modelId: requestedModel,
          _meta: {
            ...(reasoningEffort ? { reasoningEffort } : {}),
          },
        })
      } else if (resumedExistingSession && resumedModelId && params.reasoningConfig) {
        const reasoningEffort = this.reasoningEffort(params)
        await transport.request('session/set_model', {
          sessionId,
          modelId: resumedModelId,
          // An empty meta removes HBS's override and restores the model's Provider default.
          // Do not send `none`: Grok Build accepts it only for models that advertise it.
          _meta: {
            ...(reasoningEffort ? { reasoningEffort } : {}),
          },
        })
      }

      if (turn.stopRequested) {
        transport.notify('session/cancel', { sessionId })
        revokeUnconfirmedProviderSession()
        this.completeTurn(turn, [])
        return
      }

      turn.promptInFlight = true
      const promptResult = await transport.request<JsonRecord>('session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: this.buildPrompt(params, resumedExistingSession),
        }],
        _meta: {
          promptId: this.promptId(params),
        },
      }, () => { turn.promptInFlight = false })
      const stopReason = typeof promptResult?.stopReason === 'string'
        ? promptResult.stopReason
        : null
      this.acpSessionId = sessionId
      this.workspacePath = cwd
      this.systemPromptFingerprint = systemPromptFingerprint
      providerPromptConfirmed = true

      if (turn.timedOut) {
        this.completeTurn(turn, [
          ...this.drainUnconfirmedToolResults(turn),
          {
          type: 'error',
          content: this.timeoutMessage(turn),
          },
        ])
        return
      }
      if (turn.stopRequested || stopReason === 'cancelled') {
        this.completeTurn(turn, this.drainUnconfirmedToolResults(turn))
        return
      }
      this.completeTurn(turn, this.drainUnconfirmedToolResults(turn))
    } catch (error) {
      if (turn.finished) return
      if (providerSessionPrepared && !providerPromptConfirmed) {
        revokeUnconfirmedProviderSession()
      }
      if (turn.timedOut) {
        this.completeTurn(turn, [
          ...this.drainUnconfirmedToolResults(turn),
          {
            type: 'error',
            content: this.timeoutMessage(turn),
          },
        ])
      } else if (turn.stopRequested) {
        this.completeTurn(turn, this.drainUnconfirmedToolResults(turn))
      } else {
        const detail = redactDiagnostic(stderr).slice(0, 1_000)
        const message = this.errorMessage(error)
        this.completeTurn(turn, [...this.drainUnconfirmedToolResults(turn), {
          type: 'error',
          content: detail ? `${message}: ${detail}` : message,
        }])
      }
    } finally {
      params.signal?.removeEventListener('abort', abortHandler)
    }
  }

  private handleNotification(turn: ActiveTurn, message: ProtocolNotification) {
    if (turn.finished) return
    const envelope = grokBuildSessionUpdateEnvelope(message)
    if (!envelope) return
    if (
      turn.acpSessionId
      && envelope.sessionId
      && envelope.sessionId !== turn.acpSessionId
    ) {
      return
    }
    const update = envelope.update

    const usageChunk = turn.usageTracker.usageChunk(update)
    if (usageChunk) turn.queue.push(usageChunk)

    if (update.sessionUpdate === 'agent_message_chunk') {
      const text = extractContentText(update.content)
      if (text) turn.queue.push({ type: 'text', content: text })
      return
    }
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const text = extractContentText(update.content)
      if (text && turn.includeThinking) turn.queue.push({ type: 'thinking', content: text })
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      return
    }
    // Observations can later supply arguments for a permission request.
    if (!turn.promptInFlight || !turn.acpSessionId || envelope.sessionId !== turn.acpSessionId) return

    const callId = providerToolCallId(update)
    if (!callId) return
    const previous = turn.observedTools.get(callId)
    if (previous && (previous.resultEmitted || previous.sourceCallId !== update.toolCallId)) return
    const observed = previous ?? { sourceCallId: update.toolCallId, action: {}, resultEmitted: false }
    const reportedAction = updateToolAction(undefined, update)
    observed.action = { ...observed.action, ...reportedAction }
    if (update.rawOutput != null) observed.rawOutput = boundedValue(update.rawOutput)
    turn.observedTools.set(callId, observed)
    if (isTerminalToolStatus(update.status)) {
      observed.resultEmitted = true
      const success = update.status === 'completed'
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: GROK_PROVIDER_NAME,
        status: update.status,
        toolName: observedToolName(observed),
        output: observed.rawOutput ?? boundedValue(observed.action.content),
      }
      turn.queue.push(observedToolCallChunk(callId, observed))
      turn.queue.push({
        type: 'tool_result',
        content: '',
        callId,
        success,
        result,
        resultJson: JSON.stringify(result),
        ...(!success ? { error: `Grok provider-native tool ${String(update.status)}.` } : {}),
        executionProvenance: 'provider_observed',
        providerName: GROK_PROVIDER_NAME,
      })
      observed.action = {}
      observed.rawOutput = undefined
      turn.lastPermissionActions.delete(callId)
    } else if (!previous) {
      // ACP updates may replace rawInput. Keep the live card provisional until
      // a single authoritative tool_call can carry the last complete snapshot.
      turn.queue.push({
        type: 'tool_call_delta',
        content: '',
        callId,
        toolName: observedToolName(observed),
        argumentsDelta: '',
      })
    }
    for (const [id, pending] of turn.pendingPermissions) {
      if (pending.callId === callId && (observed.resultEmitted || Object.entries(reportedAction)
        .some(([field, value]) => !sameToolPermissionValue(value, pending.action[field])))) {
        cancelPendingToolPermission(turn, id)
      }
    }
  }

  private async handleServerRequest(
    turn: ActiveTurn,
    message: ProtocolRequest,
  ) {
    if (message.method !== 'session/request_permission') {
      turn.transport.respondError(message.id, -32601, 'Unsupported ACP server request')
      return
    }
    const params = message.params
    const call = params?.toolCall
    const callId = isRecord(call) ? call.toolCallId : undefined
    if (turn.seenPermissionRequests.has(message.id)) {
      cancelPendingToolPermission(turn, message.id)
      return
    }
    turn.seenPermissionRequests.add(message.id)
    if (!this.isLivePermissionTurn(turn) || params?.sessionId !== turn.acpSessionId
      || !isRecord(call) || typeof callId !== 'string' || !callId.trim()
      || boundedText(callId, 4_096) !== callId) {
      respondToToolPermission(turn, message.id)
      return
    }
    const competingPermission = [...turn.pendingPermissions.entries()].find(([, pending]) => pending.callId === callId)
    if (competingPermission) {
      cancelPendingToolPermission(turn, competingPermission[0])
      respondToToolPermission(turn, message.id)
      return
    }
    const { allow, reject } = oneTimePermissionOptions(params.options)
    const observed = turn.observedTools.get(callId)
    const action = { ...updateToolAction(observed?.action, call), toolCallId: callId }
    const requestPermission = this.options.requestToolPermission
    if (turn.nativeToolsDisabled || observed?.resultEmitted || (observed && observed.sourceCallId !== callId)
      || isTerminalToolStatus(call.status)
      || !allow || !requestPermission || !describesToolAction(action)) {
      respondToToolPermission(turn, message.id, reject)
      return
    }
    if (sameToolPermissionValue(action, turn.lastPermissionActions.get(callId))) {
      respondToToolPermission(turn, message.id)
      return
    }
    turn.lastPermissionActions.set(callId, action)
    const pending: PendingToolPermission = {
      callId, action, controller: new AbortController(), responseQueued: false,
    }
    turn.pendingPermissions.set(message.id, pending)
    let decision: Awaited<ReturnType<GrokBuildToolPermissionRequester>> = 'cancelled'
    try {
      decision = await requestPermission({
        sessionId: turn.hostSessionId!,
        workspacePath: turn.workspacePath,
        toolCall: cloneFrozenJsonValue(action as JsonObject),
        signal: pending.controller.signal,
      })
    } catch {
      // A closed or unavailable dialog cannot authorize the operation.
    }
    if (turn.pendingPermissions.get(message.id) !== pending) return
    pending.responseQueued = true
    respondToToolPermission(turn, message.id, () => {
      if (turn.pendingPermissions.get(message.id) !== pending) return undefined
      turn.pendingPermissions.delete(message.id)
      if (!this.isLivePermissionTurn(turn)) return undefined
      if (decision === 'allow_once') return allow
      return decision === 'reject' ? reject : undefined
    })
  }

  private isLivePermissionTurn(turn: ActiveTurn): boolean {
    return this.activeTurn === turn && turn.promptInFlight && !turn.finished && !turn.stopRequested
      && Boolean(turn.acpSessionId)
      && revalidateExternalAgentMainWorkspaceBinding(turn.workspaceBinding)
      && turn.workspaceBinding.sessionId === turn.hostSessionId
      && turn.workspaceBinding.canonicalPath === turn.workspacePath
  }

  private requestCancellation(turn: ActiveTurn, timedOut: boolean) {
    if (turn.finished) return
    turn.stopRequested = true
    turn.timedOut ||= timedOut && turn.timeoutMs !== null
    for (const id of turn.pendingPermissions.keys()) cancelPendingToolPermission(turn, id)
    if (turn.acpSessionId) {
      turn.transport.notify('session/cancel', { sessionId: turn.acpSessionId })
    }
    if (turn.forceStopHandle) return
    turn.forceStopHandle = setTimeout(() => {
      if (turn.finished) return
      terminateChildProcess(turn.proc)
      this.completeTurn(
        turn,
        turn.timedOut
          ? [
              ...this.drainUnconfirmedToolResults(turn),
              {
                type: 'error',
                content: this.timeoutMessage(turn),
              },
            ]
          : this.drainUnconfirmedToolResults(turn),
      )
    }, this.options.cancelGraceMs ?? GROK_CANCEL_GRACE_MS)
  }

  private drainUnconfirmedToolResults(turn: ActiveTurn): ChatChunk[] {
    const chunks: ChatChunk[] = []
    for (const [callId, observed] of turn.observedTools) {
      if (observed.resultEmitted) continue
      observed.resultEmitted = true
      const output = observed.rawOutput ?? observed.action.content
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: GROK_PROVIDER_NAME,
        status: 'provider_outcome_unconfirmed',
        reasonCode: 'provider_outcome_unconfirmed',
        toolName: observedToolName(observed),
        ...(output === undefined ? {} : { output: boundedValue(output) }),
      }
      chunks.push(observedToolCallChunk(callId, observed))
      chunks.push({
        type: 'tool_result',
        content: '',
        callId,
        success: false,
        result,
        resultJson: JSON.stringify(result),
        error: 'Grok provider-native tool outcome is unconfirmed.',
        executionProvenance: 'provider_observed',
        providerName: GROK_PROVIDER_NAME,
      })
    }
    return chunks
  }

  private timeoutMessage(turn: ActiveTurn): string {
    return turn.timeoutMs === null
      ? 'Grok Build CLI 会话已取消'
      : `Grok Build CLI 会话超时（>${Math.round(turn.timeoutMs / 1_000)}s）`
  }

  private completeTurn(turn: ActiveTurn, chunks: ChatChunk[]) {
    if (turn.finished) return
    turn.finished = true
    turn.promptInFlight = false
    for (const pending of turn.pendingPermissions.values()) pending.controller.abort()
    turn.pendingPermissions.clear()
    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle)
    if (turn.forceStopHandle) clearTimeout(turn.forceStopHandle)
    for (const chunk of chunks) turn.queue.push(chunk)
    turn.queue.push({ type: 'done', content: '' })
    turn.queue.close()
    turn.transport.close()
    terminateChildProcess(turn.proc)
    if (this.activeTurn === turn) this.activeTurn = null
  }

  private buildPrompt(params: ChatParams, resumed: boolean): string {
    if (resumed) {
      const latestUser = [...params.messages].reverse().find((message) => message.role === 'user')
      if (latestUser?.content) return latestUser.content
    }
    const parts: string[] = []
    if (params.systemPrompt?.trim()) parts.push(`System:\n${params.systemPrompt.trim()}`)
    for (const message of params.messages) {
      const content = message.content
      if (!content) continue
      const label = message.role === 'assistant'
        ? 'Assistant'
        : message.role === 'system'
          ? 'System'
          : 'User'
      parts.push(`${label}:\n${content}`)
    }
    return parts.join('\n\n')
  }

  private reasoningEffort(params: ChatParams): string | undefined {
    switch (params.reasoningConfig?.tier) {
      case 'low':
        return 'low'
      case 'mid':
        return 'medium'
      case 'high':
        return 'high'
      case 'max':
        return 'max'
      default:
        return undefined
    }
  }

  private fingerprintSystemPrompt(value: string | undefined): string {
    return `sha256:${createHash('sha256').update(value?.trim() ?? '', 'utf8').digest('hex')}`
  }

  private promptId(params: ChatParams): string {
    return params.sessionId?.trim()
      ? `${params.sessionId}-grok-prompt-${Date.now()}`
      : `grok-prompt-${Date.now()}`
  }

  private errorMessage(error: unknown): string {
    return redactDiagnostic(error instanceof Error ? error.message : String(error))
  }
}
