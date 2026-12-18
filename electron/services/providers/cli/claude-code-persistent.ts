// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import { ClaudeSubagentCompletionObserver } from './claude-subagent-completion'
import type {
  AIProvider,
  ChatChunk,
  ChatParams,
  ProviderSessionState,
} from '../../ai/types'
import {
  appendCappedStderr,
  resolveCliSpawnCommand,
  resolveExplicitCliTimeoutMs,
  scheduleExplicitCliTimeout,
  terminateChildProcess,
} from './process-utils'
import { claudeResultUsageChunk } from './claude-usage'
import {
  buildRuntimeAdapterSystemPrompt,
  getRuntimeAdapterProfile,
} from '../runtime/runtime-adapter'
import { ClaudeCliNativeToolEventProjector } from './claude-cli-native-tool-events'
import {
  mergeHostManagedCliSystemPrompt,
  normalizeHostManagedCliParams,
  resolveHostBoundCliWorkingDirectory,
  shouldHostManageCliRuntime,
} from './host-managed-runtime'
import { createRuntimeProcessLocaleGuard } from './runtime-locale-guard-port'
import { isProviderNativeToolsDisabled } from '../../ai/provider-native-tool-policy'
import { buildClaudeCliNativeToolPolicyArgs } from './claude-native-tool-policy'
import {
  readClaudeCodeRuntimeConfig,
  type ClaudeCodeRuntimeConfig,
} from '@shared/providers/externalAgentRuntimeConfig'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isVisibleClaudeCliChunk(chunk: ChatChunk) {
  return chunk.type === 'thinking'
    || chunk.type === 'text'
    || chunk.type === 'tool_call'
    || chunk.type === 'tool_result'
}

function getClaudeResultText(obj: Readonly<Record<string, unknown>>) {
  return typeof obj.result === 'string' ? obj.result.trim() : ''
}

function getClaudeResultError(obj: Readonly<Record<string, unknown>>): string {
  if (Array.isArray(obj.errors)) {
    const joined = obj.errors
      .filter((entry: unknown): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry: string) => entry.trim())
      .join('; ')
    if (joined) {
      return joined
    }
  }
  return getClaudeResultText(obj) || 'Claude 返回错误'
}

function buildClaudeControlResponse(obj: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  if (obj.type !== 'control_request' || typeof obj.request_id !== 'string' || !obj.request_id) {
    return null
  }
  const request = isRecord(obj.request) ? obj.request : undefined
  const subtype = typeof request?.subtype === 'string' ? request.subtype : 'unknown'
  if (subtype === 'can_use_tool') {
    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: obj.request_id,
        response: {
          behavior: 'deny',
          message:
            'Interactive tool permission prompts are unavailable in headless HBS CLI mode. Configure defaultMode or allowedTools in Claude settings if needed.',
        },
      },
    }
  }
  return {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: obj.request_id,
      error: `Unsupported control_request subtype: ${subtype}`,
    },
  }
}

const CLAUDE_PERSISTENT_DEBUG = process.env.HBS_DEBUG_CLAUDE_PERSISTENT === '1'
interface BootstrapConfig {
  executable: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'max'
  nativeToolsDisabled: boolean
  allowedTools?: string[]
  mcpServerAssetIds?: string[]
  cwd: string
  systemPrompt?: string
  hostManagedRuntime: boolean
}

interface TurnState {
  params: ChatParams
  channel: AsyncChunkChannel
  timeoutHandle: NodeJS.Timeout | null
  stopRequested: boolean
  emittedVisibleChunk: boolean
  allowResumeFallback: boolean
  spawnedWithResumeSessionId: string | null
  nativeToolsDisabled: boolean
  previousSessionId: string | null
  sessionId?: string
  model?: string
  nativeToolEvents: ClaudeCliNativeToolEventProjector
}

function debugPersistentCli(event: string, details?: Record<string, unknown>) {
  if (!CLAUDE_PERSISTENT_DEBUG) {
    return
  }
  if (details) {
    console.log('[ClaudePersistentCli]', event, details)
  } else {
    console.log('[ClaudePersistentCli]', event)
  }
}

function warnPersistentCli(event: string, details?: Record<string, unknown>) {
  if (details) {
    console.warn('[ClaudePersistentCli]', event, details)
  } else {
    console.warn('[ClaudePersistentCli]', event)
  }
}

class AsyncChunkChannel {
  private queue: ChatChunk[] = []
  private pending: Array<(value: IteratorResult<ChatChunk>) => void> = []
  private closed = false

  push(chunk: ChatChunk) {
    if (this.closed) return
    const resolver = this.pending.shift()
    if (resolver) {
      resolver({ value: chunk, done: false })
      return
    }
    this.queue.push(chunk)
  }

  close() {
    if (this.closed) return
    this.closed = true
    while (this.pending.length > 0) {
      const resolver = this.pending.shift()
      resolver?.({ value: undefined as never, done: true })
    }
  }

  async *iterate(): AsyncGenerator<ChatChunk> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!
        continue
      }
      if (this.closed) {
        return
      }
      const next = await new Promise<IteratorResult<ChatChunk>>((resolve) => {
        this.pending.push(resolve)
      })
      if (next.done) {
        return
      }
      yield next.value
    }
  }
}

export class ClaudeCodePersistentCliProvider implements AIProvider {
  readonly name = 'claude-code-persistent-cli'
  readonly contextHistoryOwnership = 'provider_thread' as const

  private process: ChildProcess | null = null
  private model?: string
  private cliSessionId: string | null = null
  private sawPartialSinceMessageStart = false
  private stdoutBuffer = ''
  private stderrBuf = ''
  private bootstrapKey: string | null = null
  private currentTurn: TurnState | null = null
  private readonly subagentCompletion = new ClaudeSubagentCompletionObserver()
  private processHostSessionId?: string
  private ignoredProcesses = new WeakSet<ChildProcess>()
  private readonly detachedNativeToolEvents = new ClaudeCliNativeToolEventProjector(
    'claude_code_persistent_cli',
  )

  constructor(model?: string) {
    this.model = model
  }

  async *sendMessage(params: ChatParams): AsyncGenerator<ChatChunk> {
    if (this.currentTurn) {
      yield { type: 'error', content: 'Claude 持久会话当前仍在处理上一条消息' }
      return
    }
    if (params.signal?.aborted) {
      yield { type: 'done', content: '' }
      return
    }

    const effectiveParams = normalizeHostManagedCliParams(params)
    const nativeToolsDisabled = isProviderNativeToolsDisabled(
      effectiveParams.hostProviderNativeToolPolicy,
    )
    if (nativeToolsDisabled) {
      this.cliSessionId = null
    }
    let workingDirectory: string
    try {
      workingDirectory = resolveHostBoundCliWorkingDirectory(effectiveParams)
    } catch (error) {
      yield { type: 'error', content: error instanceof Error ? error.message : String(error) }
      yield { type: 'done', content: '' }
      return
    }
    const runtimeConfig = readClaudeCodeRuntimeConfig(effectiveParams.externalAgentConfig)
    const timeoutMs = resolveExplicitCliTimeoutMs(runtimeConfig?.timeoutMs)
    const channel = new AsyncChunkChannel()
    const timeoutHandle = scheduleExplicitCliTimeout(timeoutMs, () => {
      if (timeoutMs === null) return
      this.failCurrentTurn(`Claude 持久会话超时（>${Math.round(timeoutMs / 1000)}s）`, true)
    })

    this.currentTurn = {
      params: effectiveParams,
      channel,
      timeoutHandle,
      stopRequested: false,
      emittedVisibleChunk: false,
      allowResumeFallback: true,
      spawnedWithResumeSessionId: null,
      nativeToolsDisabled,
      previousSessionId: this.cliSessionId,
      sessionId: effectiveParams.sessionId,
      model: runtimeConfig?.model || effectiveParams.model || this.model,
      nativeToolEvents: new ClaudeCliNativeToolEventProjector('claude_code_persistent_cli'),
    }

    debugPersistentCli('turn start', {
      sessionId: effectiveParams.sessionId ?? null,
      model: runtimeConfig?.model || effectiveParams.model || this.model || null,
      hasResumeToken: Boolean(this.cliSessionId),
      cwd: workingDirectory,
    })

    const abortHandler = () => {
      this.stop()
    }

    if (effectiveParams.signal?.aborted) {
      abortHandler()
    } else {
      effectiveParams.signal?.addEventListener('abort', abortHandler, { once: true })
    }

    if (this.currentTurn?.channel !== channel) {
      yield* channel.iterate()
      return
    }

    try {
      this.stderrBuf = ''
      const hasConversationContext = this.ensureProcess(effectiveParams)
      const promptText = this.buildPromptText(effectiveParams, hasConversationContext)
      this.writeUserMessage(promptText)
      yield* channel.iterate()
    } catch (error) {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      const message = error instanceof Error ? error.message : String(error)
      if (this.currentTurn?.channel === channel) {
        this.currentTurn = null
      }
      channel.push({ type: 'error', content: message })
      channel.close()
      yield* channel.iterate()
    } finally {
      effectiveParams.signal?.removeEventListener('abort', abortHandler)
    }
  }

  stop() {
    if (!this.currentTurn) {
      return
    }
    debugPersistentCli('turn stop requested', {
      sessionId: this.currentTurn.sessionId ?? null,
      model: this.currentTurn.model ?? null,
      hasResumeToken: Boolean(this.cliSessionId),
    })
    this.currentTurn.stopRequested = true
    this.finishCurrentTurnAsStopped()
  }

  destroy() {
    this.teardownProcess(false)
    this.cliSessionId = null
    this.sawPartialSinceMessageStart = false
    this.bootstrapKey = null
    this.detachedNativeToolEvents.reset()
  }

  getSessionState(): ProviderSessionState | null {
    if (!this.cliSessionId) {
      return null
    }
    return {
      provider: this.name,
      backendType: 'claude_code',
      model: this.model,
      resumeToken: this.cliSessionId,
    }
  }

  restoreSessionState(state: ProviderSessionState | null) {
    if (!state || typeof state.resumeToken !== 'string' || !state.resumeToken) {
      return
    }
    if (state.provider !== this.name && state.provider !== 'claude-code-cli') {
      return
    }
    this.cliSessionId = state.resumeToken
  }

  private ensureProcess(params: ChatParams): boolean {
    const bootstrap = this.resolveBootstrapConfig(params)
    if (bootstrap.nativeToolsDisabled) {
      this.cliSessionId = null
    }
    const nextKey = JSON.stringify(bootstrap)

    // 常驻模式只在关键启动参数不变时复用同一进程；
    // model/cwd/systemPrompt 变化则直接重建，避免进程内热切换状态失真。
    if (this.process && this.bootstrapKey === nextKey) {
      if (this.currentTurn) {
        this.currentTurn.spawnedWithResumeSessionId = null
      }
      debugPersistentCli('reuse existing process', {
        sessionId: this.currentTurn?.sessionId ?? null,
        model: bootstrap.model ?? null,
        cwd: bootstrap.cwd,
      })
      return true
    }

    if (this.process) {
      debugPersistentCli('rebuild process due to bootstrap change', {
        sessionId: this.currentTurn?.sessionId ?? null,
        model: bootstrap.model ?? null,
        cwd: bootstrap.cwd,
        hasResumeToken: Boolean(this.cliSessionId),
      })
      this.teardownProcess(false)
      this.cliSessionId = null
    }

    const resumeSessionId = bootstrap.nativeToolsDisabled ? null : this.cliSessionId
    if (this.currentTurn) {
      this.currentTurn.spawnedWithResumeSessionId = resumeSessionId
      this.currentTurn.previousSessionId = resumeSessionId
    }
    const args = this.buildProcessArgs(bootstrap)
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId)
    }

    const invocation = resolveCliSpawnCommand(bootstrap.executable, args)
    const localeGuard = createRuntimeProcessLocaleGuard({
      env: { ...process.env },
      inheritProcessEnv: false,
    })
    const currentWorkingDirectory = resolveHostBoundCliWorkingDirectory(params)
    if (currentWorkingDirectory !== bootstrap.cwd) {
      throw new Error('External agent workspace binding changed before process startup.')
    }
    const proc = spawn(invocation.command, invocation.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      cwd: currentWorkingDirectory,
      env: localeGuard.env,
    })

    debugPersistentCli('spawn process', {
      sessionId: this.currentTurn?.sessionId ?? null,
      model: bootstrap.model ?? null,
      cwd: bootstrap.cwd,
      hasResumeToken: Boolean(this.cliSessionId),
    })

    this.process = proc
    this.processHostSessionId = params.sessionId
    this.bootstrapKey = nextKey
    this.stdoutBuffer = ''
    this.stderrBuf = ''
    this.sawPartialSinceMessageStart = false

    const stdoutDecoder = new StringDecoder('utf8')
    proc.stdout?.on('data', (data: Buffer | string) => {
      this.handleStdoutData(typeof data === 'string' ? data : stdoutDecoder.write(data))
    })
    proc.stderr?.on('data', (data: Buffer) => {
      this.stderrBuf = appendCappedStderr(this.stderrBuf, data)
    })
    proc.on('error', (err) => {
      if (this.ignoredProcesses.has(proc)) {
        this.ignoredProcesses.delete(proc)
        return
      }
      warnPersistentCli('process error', {
        sessionId: this.currentTurn?.sessionId ?? null,
        message: err.message,
      })
      this.stderrBuf = appendCappedStderr(this.stderrBuf, err.message)
      this.markProcessUnusable(true)
      this.failCurrentTurn(`Claude 持久会话启动失败: ${err.message}`, false)
    })
    proc.on('close', (code) => {
      if (this.ignoredProcesses.has(proc)) {
        this.ignoredProcesses.delete(proc)
        return
      }
      const trailing = stdoutDecoder.end()
      if (trailing) {
        this.handleStdoutData(trailing)
      }
      if (this.stdoutBuffer.trim()) {
        const leftover = this.stdoutBuffer.trim()
        this.stdoutBuffer = ''
        this.handleStreamObject(leftover)
      }
      debugPersistentCli('process close', {
        sessionId: this.currentTurn?.sessionId ?? null,
        code,
        stopRequested: Boolean(this.currentTurn?.stopRequested),
      })
      const hadTurn = this.currentTurn
      this.markProcessUnusable(true)

      if (!hadTurn) {
        return
      }

      if (hadTurn.stopRequested) {
        return
      }

      if (code !== 0) {
        const detail = this.stderrBuf.trim()
        if (this.canRetryTurnWithoutResume(hadTurn)) {
          this.retryTurnWithoutResume(hadTurn, detail || `exit code ${code}`)
          return
        }
        this.failCurrentTurn(
          detail ? `Claude 持久会话退出码 ${code}: ${detail}` : `Claude 持久会话异常退出（${code}）`,
          false,
        )
      } else {
        this.failCurrentTurn('Claude 持久会话已结束', false)
      }
    })
    return Boolean(resumeSessionId)
  }

  private canRetryTurnWithoutResume(turn: TurnState): boolean {
    return (
      turn.allowResumeFallback
      && Boolean(turn.spawnedWithResumeSessionId)
      && !turn.emittedVisibleChunk
      && !turn.stopRequested
      && !turn.params.signal?.aborted
    )
  }

  private retryTurnWithoutResume(turn: TurnState, reason: string) {
    warnPersistentCli('resume failed; retrying with full history', {
      sessionId: turn.sessionId ?? null,
      reason,
    })
    turn.allowResumeFallback = false
    turn.spawnedWithResumeSessionId = null
    turn.previousSessionId = null
    turn.nativeToolEvents.reset()
    this.sawPartialSinceMessageStart = false
    this.teardownProcess(false)

    try {
      this.stderrBuf = ''
      const hasConversationContext = this.ensureProcess(turn.params)
      const promptText = this.buildPromptText(turn.params, hasConversationContext)
      this.writeUserMessage(promptText)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.failCurrentTurn(message, true)
    }
  }

  private resolveBootstrapConfig(params: ChatParams): BootstrapConfig {
    const cliParams = normalizeHostManagedCliParams(params)
    const executable = 'claude'
    const runtimeConfig = readClaudeCodeRuntimeConfig(cliParams.externalAgentConfig)
    const model = runtimeConfig?.model || cliParams.model || this.model
    const nativeToolsDisabled = isProviderNativeToolsDisabled(
      cliParams.hostProviderNativeToolPolicy,
    )
    return {
      executable,
      model,
      effort: this.resolveEffort(runtimeConfig),
      nativeToolsDisabled,
      allowedTools: cliParams.allowedTools,
      mcpServerAssetIds: cliParams.mcpServerAssets?.map((asset) => asset.id),
      cwd: resolveHostBoundCliWorkingDirectory(cliParams),
      systemPrompt: buildRuntimeAdapterSystemPrompt(
        mergeHostManagedCliSystemPrompt(cliParams.systemPrompt, { nativeToolsDisabled }),
        getRuntimeAdapterProfile('claude_cli_persistent_mcp'),
      ),
      hostManagedRuntime: shouldHostManageCliRuntime(),
    }
  }

  private buildProcessArgs(bootstrap: BootstrapConfig): string[] {
    const args: string[] = [
      '--print',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      ...(bootstrap.nativeToolsDisabled ? ['--no-session-persistence'] : []),
      '--disable-slash-commands',
    ]
    args.push(...buildClaudeCliNativeToolPolicyArgs(bootstrap.nativeToolsDisabled))

    if (bootstrap.model) {
      args.push('--model', bootstrap.model)
    }

    if (bootstrap.effort) {
      args.push('--effort', bootstrap.effort)
    }

    if (bootstrap.systemPrompt) {
      args.push(bootstrap.hostManagedRuntime ? '--system-prompt' : '--append-system-prompt', bootstrap.systemPrompt)
    }

    return args
  }

  private handleStdoutData(chunk: string) {
    this.stdoutBuffer += chunk
    const lines = this.stdoutBuffer.split('\n')
    this.stdoutBuffer = lines.pop() || ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      this.handleStreamObject(trimmed)
    }
  }

  private handleStreamObject(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      const trimmed = line.trim()
      if (trimmed) {
        this.stderrBuf = appendCappedStderr(this.stderrBuf, `${trimmed}\n`)
      }
      return
    }
    if (!isRecord(parsed)) {
      return
    }
    const obj = parsed

    const controlResponse = buildClaudeControlResponse(obj)
    if (controlResponse) {
      if (this.process?.stdin && !this.process.stdin.destroyed) {
        this.writeStructuredInput(controlResponse)
      }
      return
    }

    if (
      !this.currentTurn?.nativeToolsDisabled
      && typeof obj.session_id === 'string'
      && obj.session_id
      && !(obj.type === 'result' && obj.is_error)
    ) {
      const changed = this.cliSessionId !== obj.session_id
      this.cliSessionId = obj.session_id
      if (changed) {
        debugPersistentCli('session id observed', {
          sessionId: this.currentTurn?.sessionId ?? null,
          cliSessionId: obj.session_id,
        })
      }
    }

    this.subagentCompletion.observe(obj, this.currentTurn?.sessionId ?? this.processHostSessionId)
    const turn = this.currentTurn
    if (!turn) {
      return
    }

    if (obj.type === 'result' && obj.is_error && this.canRetryTurnWithoutResume(turn)) {
      this.retryTurnWithoutResume(turn, getClaudeResultError(obj))
      return
    }

    const chunks = this.parseObject(obj)
    for (const chunk of chunks) {
      if (isVisibleClaudeCliChunk(chunk)) {
        turn.emittedVisibleChunk = true
      }
      turn.channel.push(chunk)
    }

    // `result` 是当前这一轮请求的明确结束信号。
    // 进程本身保持存活，后续轮次继续复用同一个 stdin/stdout 通道。
    if (obj.type === 'result') {
      debugPersistentCli('turn result', {
        sessionId: turn.sessionId ?? null,
        model: turn.model ?? null,
        isError: Boolean(obj.is_error),
      })
      if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle)
      if (obj.stop_reason === 'tool_deferred' && obj.deferred_tool_use) {
        turn.channel.push({
          type: 'error',
          content: 'Claude CLI-native deferred tool use is disabled in host-managed runtime.',
        })
        turn.channel.push({ type: 'done', content: '' })
      } else if (obj.is_error) {
        this.cliSessionId = turn.previousSessionId
        turn.channel.push({ type: 'error', content: getClaudeResultError(obj) })
      } else {
        const resultText = getClaudeResultText(obj)
        if (!turn.emittedVisibleChunk && resultText) {
          turn.channel.push({ type: 'text', content: resultText })
        }
        turn.channel.push({ type: 'done', content: '' })
      }
      turn.channel.close()
      this.currentTurn = null
      this.sawPartialSinceMessageStart = false
    }
  }

  private parseObject(
    obj: Record<string, unknown>,
    nativeToolEvents = this.currentTurn?.nativeToolEvents ?? this.detachedNativeToolEvents,
  ): ChatChunk[] {
    const chunks: ChatChunk[] = []

    if (obj.type === 'stream_event') {
      const event = isRecord(obj.event) ? obj.event : undefined
      if (event?.type === 'message_start') {
        this.sawPartialSinceMessageStart = false
      }
      if (event?.type === 'content_block_delta') {
        const delta = isRecord(event.delta) ? event.delta : undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          this.sawPartialSinceMessageStart = true
          chunks.push({ type: 'text', content: delta.text })
        }
        if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          this.sawPartialSinceMessageStart = true
          chunks.push({ type: 'thinking', content: delta.thinking })
        }
      }
      return chunks
    }

    if (obj.type === 'assistant') {
      const message = isRecord(obj.message) ? obj.message : undefined
      chunks.push(...nativeToolEvents.projectAssistantContent(
        message?.content,
        !this.sawPartialSinceMessageStart,
      ))
    } else if (obj.type === 'user') {
      chunks.push(...nativeToolEvents.projectUserMessage(obj))
    } else if (obj.type === 'result' && !obj.is_error) {
      chunks.push(...nativeToolEvents.drainUnconfirmedResults())
      const usageChunk = claudeResultUsageChunk(obj, {
        source: 'claude_cli_persistent',
        model: this.currentTurn?.model,
      })
      if (usageChunk) chunks.push(usageChunk)
    }

    return chunks
  }

  private writeUserMessage(promptText: string) {
    this.writeStructuredInput({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: promptText }],
      },
    })
  }

  private writeStructuredInput(payload: Record<string, unknown>) {
    const stdin = this.process?.stdin
    if (!stdin || stdin.destroyed) {
      throw new Error('Claude 持久会话 stdin 不可用')
    }
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private failCurrentTurn(message: string, terminateProcess: boolean) {
    const turn = this.currentTurn
    if (!turn) {
      if (terminateProcess) {
        this.teardownProcess(true)
      }
      return
    }

    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle)
    const issueLogger = terminateProcess ? warnPersistentCli : debugPersistentCli
    issueLogger('turn fail', {
      sessionId: turn.sessionId ?? null,
      model: turn.model ?? null,
      terminateProcess,
      message,
    })
    for (const chunk of turn.nativeToolEvents.drainUnconfirmedResults()) {
      turn.channel.push(chunk)
    }
    turn.channel.push({ type: 'error', content: message })
    turn.channel.close()
    this.currentTurn = null

    if (terminateProcess) {
      this.teardownProcess(true)
    }
  }

  private finishCurrentTurnAsStopped() {
    const turn = this.currentTurn
    if (!turn) {
      return
    }

    // 本机协议验证已确认：headless stream-json 模式下，
    // 写入 interrupt 对象不会中断当前轮，SIGINT 只会结束整个 Claude 进程。
    // 因此 stop 的正确语义就是“结束当前轮并重建底层进程”，而不是尝试伪造单轮软中断。
    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle)
    debugPersistentCli('turn stopped', {
      sessionId: turn.sessionId ?? null,
      model: turn.model ?? null,
      hasResumeToken: Boolean(this.cliSessionId),
    })
    for (const chunk of turn.nativeToolEvents.drainUnconfirmedResults()) {
      turn.channel.push(chunk)
    }
    turn.channel.push({ type: 'done', content: '' })
    turn.channel.close()
    this.currentTurn = null
    this.teardownProcess(true)
  }

  private teardownProcess(preserveSession: boolean) {
    const proc = this.process
    this.markProcessUnusable(preserveSession)
    if (proc) {
      debugPersistentCli('terminate process', {
        sessionId: this.currentTurn?.sessionId ?? null,
        preserveSession,
        hasResumeToken: Boolean(this.cliSessionId),
      })
      this.ignoredProcesses.add(proc)
      terminateChildProcess(proc, { forceWindowsTaskkill: true })
    }
  }

  private markProcessUnusable(preserveSession: boolean) {
    // 只清理进程级状态；是否保留 Claude session_id 由调用方决定。
    // stop/崩溃后保留 session_id，下一轮仍可尝试用 `--resume` 重建上下文。
    this.process = null
    this.processHostSessionId = undefined
    this.subagentCompletion.clear()
    this.stdoutBuffer = ''
    this.bootstrapKey = null
    if (!preserveSession) {
      this.cliSessionId = null
    }
  }

  private resolveEffort(
    config: ClaudeCodeRuntimeConfig | undefined,
  ): 'low' | 'medium' | 'high' | 'max' | undefined {
    if (!config?.extendedThinking) {
      return undefined
    }
    return config.effort || undefined
  }

  private buildPromptText(params: ChatParams, hasConversationContext: boolean): string {
    const latestMessage = params.messages[params.messages.length - 1]?.content ?? ''

    if (hasConversationContext) {
      return latestMessage
    }

    if (params.messages.length <= 1) {
      return latestMessage
    }

    const parts: string[] = []
    for (const msg of params.messages) {
      const prefix = msg.role === 'user' ? 'User' : 'Assistant'
      parts.push(`${prefix}: ${msg.content}`)
    }
    return `以下是到目前为止的对话记录。请继续基于上下文回答最后一条用户消息。\n\n${parts.join('\n\n')}`
  }
}
