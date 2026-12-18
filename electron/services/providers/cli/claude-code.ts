// SPDX-License-Identifier: MPL-2.0
/**
 * Claude Code CLI Provider — spawn CLI 子进程使用订阅额度（OAuth）
 *
 * 以非交互模式调用 Claude Code CLI（--print），
 * CLI 负责请求内的 Agent 执行；适配器收发 stream-json，转发工具事件并处理取消。
 *
 * 适用于：用户登录了 Claude Max/Pro 订阅，通过 CLI 使用订阅额度。
 * Anthropic API Key 直连模式由独立的 anthropic provider 负责。
 */

import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import { ClaudeSubagentCompletionObserver } from './claude-subagent-completion'
import type {
  AIProvider,
  ChatParams,
  ChatChunk,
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

function getClaudeResultText(obj: Readonly<Record<string, unknown>> | null): string {
  return typeof obj?.result === 'string' ? obj.result.trim() : ''
}

function getClaudeResultError(obj: Readonly<Record<string, unknown>> | null): string {
  if (Array.isArray(obj?.errors)) {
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

export class ClaudeCodeCliProvider implements AIProvider {
  readonly name = 'claude-code-cli'
  readonly contextHistoryOwnership = 'provider_thread' as const
  private process: ChildProcess | null = null
  private model?: string
  private cliSessionId: string | null = null
  private sawPartialSinceMessageStart = false
  private lastResult: Record<string, unknown> | null = null
  private readonly nativeToolEvents = new ClaudeCliNativeToolEventProjector('claude_code_cli')
  private readonly subagentCompletion = new ClaudeSubagentCompletionObserver()
  private hostSessionId?: string

  constructor(model?: string) {
    this.model = model
  }

  async *sendMessage(params: ChatParams): AsyncGenerator<ChatChunk> {
    if (params.signal?.aborted) {
      yield { type: 'done', content: '' }
      return
    }
    yield* this.sendMessageInternal(params, true)
  }

  private async *sendMessageInternal(
    params: ChatParams,
    allowResumeFallback: boolean,
    resumeOnly = false,
  ): AsyncGenerator<ChatChunk> {
    const effectiveParams = normalizeHostManagedCliParams(params)
    const nativeToolsDisabled = isProviderNativeToolsDisabled(
      effectiveParams.hostProviderNativeToolPolicy,
    )
    if (nativeToolsDisabled) {
      this.cliSessionId = null
    }
    this.nativeToolEvents.reset()
    let workingDirectory: string
    try {
      workingDirectory = resolveHostBoundCliWorkingDirectory(effectiveParams)
      this.hostSessionId = effectiveParams.sessionId
    } catch (error) {
      yield { type: 'error', content: error instanceof Error ? error.message : String(error) }
      yield { type: 'done', content: '' }
      return
    }

    // 构建命令行参数
    const previousSessionId = this.cliSessionId
    const resumeSessionId = nativeToolsDisabled ? null : previousSessionId
    const promptText = resumeOnly ? '' : this.buildPromptText(effectiveParams)
    const executable = 'claude'
    const timeoutMs = resolveExplicitCliTimeoutMs(
      readClaudeCodeRuntimeConfig(effectiveParams.externalAgentConfig)?.timeoutMs,
    )

    const args = this.buildArgs(effectiveParams, getRuntimeAdapterProfile('claude_cli_stdio_mcp'))
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId)
    }
    const invocation = resolveCliSpawnCommand(executable, args)

    try {
      workingDirectory = resolveHostBoundCliWorkingDirectory(effectiveParams)
    } catch (error) {
      yield { type: 'error', content: error instanceof Error ? error.message : String(error) }
      yield { type: 'done', content: '' }
      return
    }

    console.log('[ClaudeCodeCli] 启动:', invocation.command, invocation.args.join(' ').slice(0, 240) + '...')

    // 统一启用 stdin 管道传输 stream-json，并在运行期间响应 control_request。
    const useStdin = promptText.length > 0
    this.lastResult = null
    const localeGuard = createRuntimeProcessLocaleGuard({
      env: { ...process.env },
      inheritProcessEnv: false,
    })
    const proc = spawn(invocation.command, invocation.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      cwd: workingDirectory,
      env: localeGuard.env,
    })
    this.process = proc

    const abortHandler = () => terminateChildProcess(proc)
    if (effectiveParams.signal?.aborted) {
      abortHandler()
    } else {
      effectiveParams.signal?.addEventListener('abort', abortHandler, { once: true })
    }

    if (useStdin && proc.stdin) {
      this.writeStructuredInput(proc, {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: promptText }],
        },
      })
    }

    // 收集 stderr 用于错误报告
    let stderrBuf = ''
    proc.stderr?.on('data', (data: Buffer) => {
      stderrBuf = appendCappedStderr(stderrBuf, data)
    })
    proc.on('error', (err) => {
      stderrBuf = appendCappedStderr(stderrBuf, err.message)
    })

    // 在读 stdout 之前就监听 close，防止进程退出后再注册时事件已丢失
    const exitPromise = new Promise<number>((resolve) => {
      proc.on('close', (code) => resolve(code ?? 0))
    })
    let timedOut = false
    const timeoutHandle = scheduleExplicitCliTimeout(timeoutMs, () => {
      timedOut = true
      terminateChildProcess(proc)
    })

    // 解析 stdout（stream-json 格式，每行一个 JSON）
    let buffer = ''
    let emittedVisibleChunk = false
    const stdoutDecoder = new StringDecoder('utf8')

    try {
      if (!proc.stdout) {
        yield { type: 'error', content: 'Claude CLI 未提供 stdout 流' }
        return
      }

      for await (const data of proc.stdout) {
        buffer += typeof data === 'string' ? data : stdoutDecoder.write(data)
        const lines = buffer.split('\n')
        buffer = lines.pop() || '' // 最后一行可能不完整

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue

          const chunks = this.handleParsedLine(proc, trimmed, {
            nativeToolsDisabled,
            previousSessionId,
            onDiagnosticLine: (diag) => {
              stderrBuf = appendCappedStderr(stderrBuf, `${diag}\n`)
            },
          })
          for (const chunk of chunks) {
            if (isVisibleClaudeCliChunk(chunk)) {
              emittedVisibleChunk = true
            }
            yield chunk
          }
        }
      }

      buffer += stdoutDecoder.end()

      // 处理剩余 buffer
      if (buffer.trim()) {
        const chunks = this.handleParsedLine(proc, buffer.trim(), {
          nativeToolsDisabled,
          previousSessionId,
          onDiagnosticLine: (diag) => {
            stderrBuf = appendCappedStderr(stderrBuf, `${diag}\n`)
          },
        })
        for (const chunk of chunks) {
          if (isVisibleClaudeCliChunk(chunk)) {
            emittedVisibleChunk = true
          }
          yield chunk
        }
      }

      // 等待进程结束（close 监听器已在 spawn 后立即注册，不会丢失事件）
      const exitCode = await exitPromise
      const terminalResult = this.lastResult as Record<string, unknown> | null
      const resultIsError = Boolean(terminalResult?.is_error)
      const missingResultFrame = !terminalResult && !effectiveParams.signal?.aborted && !timedOut
      const failedTurn = resultIsError || exitCode !== 0 || missingResultFrame

      if (
        failedTurn
        && allowResumeFallback
        && resumeSessionId
        && !emittedVisibleChunk
        && !timedOut
        && !effectiveParams.signal?.aborted
      ) {
        const failureDetail = resultIsError
          ? getClaudeResultError(terminalResult)
          : stderrBuf.trim() || (missingResultFrame ? 'missing terminal result frame' : `exit code ${exitCode}`)
        console.warn('[ClaudeCodeCli] --resume 失败，回退到历史回灌模式:', failureDetail)
        this.cliSessionId = null
        yield* this.sendMessageInternal(effectiveParams, false)
        return
      }

      for (const chunk of this.nativeToolEvents.drainUnconfirmedResults()) {
        emittedVisibleChunk = true
        yield chunk
      }

      if (
        exitCode === 0
        && !resultIsError
        && !missingResultFrame
        && terminalResult?.stop_reason === 'tool_deferred'
        && terminalResult?.deferred_tool_use
      ) {
        yield {
          type: 'error',
          content: 'Claude CLI-native deferred tool use is disabled in host-managed runtime.',
        }
        yield { type: 'done', content: '' }
        return
      }

      if (timedOut && timeoutMs !== null) {
        yield { type: 'error', content: `Claude CLI 超时（>${Math.round(timeoutMs / 1000)}s）` }
      } else if (resultIsError) {
        this.cliSessionId = previousSessionId
        yield { type: 'error', content: getClaudeResultError(terminalResult) }
      } else if (exitCode !== 0) {
        this.cliSessionId = previousSessionId
        const detail = stderrBuf.trim()
        yield {
          type: 'error',
          content: detail ? `CLI 退出码 ${exitCode}: ${detail}` : `CLI 异常退出（退出码 ${exitCode}）`,
        }
      } else if (missingResultFrame) {
        this.cliSessionId = previousSessionId
        const detail = stderrBuf.trim()
        yield {
          type: 'error',
          content: detail
            ? `Claude CLI 流未完整结束（缺少终态 result 帧）: ${detail}`
            : 'Claude CLI 流未完整结束（缺少终态 result 帧）',
        }
      } else if (!emittedVisibleChunk) {
        const resultText = getClaudeResultText(this.lastResult)
        if (resultText) {
          yield { type: 'text', content: resultText }
        }
      }

      yield { type: 'done', content: '' }
    } catch (err: unknown) {
      for (const chunk of this.nativeToolEvents.drainUnconfirmedResults()) {
        yield chunk
      }
      const msg = err instanceof Error ? err.message : String(err)
      yield { type: 'error', content: msg }
    } finally {
      effectiveParams.signal?.removeEventListener('abort', abortHandler)
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.end()
      }
      if (this.process === proc) {
        this.process = null
      }
    }
  }

  stop() {
    if (this.process) {
      console.log('[ClaudeCodeCli] 终止进程')
      terminateChildProcess(this.process)
      this.process = null
    }
  }

  destroy() {
    this.stop()
    this.subagentCompletion.clear()
    this.cliSessionId = null
    this.sawPartialSinceMessageStart = false
    this.nativeToolEvents.reset()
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
    if (
      typeof state?.resumeToken !== 'string'
      || !state.resumeToken
      || (state.provider !== this.name && state.provider !== 'claude-code-persistent-cli')
    ) {
      return
    }
    this.cliSessionId = state.resumeToken
  }

  /** 构建 CLI 参数（不含 -p 和消息内容） */
  private buildArgs(
    params: ChatParams,
    runtimeAdapter = getRuntimeAdapterProfile('claude_cli_stdio_mcp'),
  ): string[] {
    const cliParams = normalizeHostManagedCliParams(params)
    const config = readClaudeCodeRuntimeConfig(cliParams.externalAgentConfig)
    const nativeToolsDisabled = isProviderNativeToolsDisabled(
      cliParams.hostProviderNativeToolPolicy,
    )
    const args: string[] = [
      '--print',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      ...(nativeToolsDisabled ? ['--no-session-persistence'] : []),
      '--disable-slash-commands',
    ]
    args.push(...buildClaudeCliNativeToolPolicyArgs(nativeToolsDisabled))

    // 模型选择
    const model = config?.model || cliParams.model || this.model
    if (model) {
      args.push('--model', model)
    }

    const effort = this.resolveEffort(config)
    if (effort) {
      args.push('--effort', effort)
    }

    // 追加系统提示词
    const runtimeSystemPrompt = buildRuntimeAdapterSystemPrompt(
      mergeHostManagedCliSystemPrompt(cliParams.systemPrompt, { nativeToolsDisabled }),
      runtimeAdapter,
    )
    if (runtimeSystemPrompt) {
      args.push(shouldHostManageCliRuntime() ? '--system-prompt' : '--append-system-prompt', runtimeSystemPrompt)
    }

    return args
  }

  private resolveEffort(
    config: ClaudeCodeRuntimeConfig | undefined,
  ): 'low' | 'medium' | 'high' | 'max' | undefined {
    if (!config?.extendedThinking) {
      return undefined
    }
    return config.effort || undefined
  }

  /** 构建通过 stdin 传给 Claude CLI 的文本 prompt */
  private buildPromptText(params: ChatParams): string {
    const latestMessage = params.messages[params.messages.length - 1]?.content ?? ''

    if (this.cliSessionId) {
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

  private handleParsedLine(
    proc: ChildProcess,
    line: string,
    options: {
      nativeToolsDisabled: boolean
      previousSessionId: string | null
      onDiagnosticLine?: (line: string) => void
    },
  ): ChatChunk[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      const trimmed = line.trim()
      if (trimmed) {
        console.warn('[ClaudeCodeCli] stream-json 非 JSON 诊断输出:', trimmed.slice(0, 240))
        options.onDiagnosticLine?.(trimmed)
      }
      return []
    }
    if (!isRecord(parsed)) {
      const trimmed = line.trim()
      if (trimmed) {
        console.warn('[ClaudeCodeCli] stream-json 非对象帧诊断输出:', trimmed.slice(0, 240))
        options.onDiagnosticLine?.(trimmed)
      }
      return []
    }
    const controlResponse = buildClaudeControlResponse(parsed)
    if (controlResponse) {
      if (proc.stdin && !proc.stdin.destroyed) {
        this.writeStructuredInput(proc, controlResponse)
      }
      return []
    }
    const chunks = this.parseObject(parsed, options)
    if (parsed.type === 'result' && proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.end()
    }
    return chunks
  }

  private parseObject(
    obj: Record<string, unknown>,
    options: { nativeToolsDisabled: boolean; previousSessionId: string | null },
  ): ChatChunk[] {
    const chunks: ChatChunk[] = []
    this.subagentCompletion.observe(obj, this.hostSessionId)

    if (
      !options.nativeToolsDisabled
      && typeof obj.session_id === 'string'
      && obj.session_id
      && !(obj.type === 'result' && obj.is_error)
    ) {
      this.cliSessionId = obj.session_id
    }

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
    } else if (obj.type === 'assistant') {
      const message = isRecord(obj.message) ? obj.message : undefined
      chunks.push(...this.nativeToolEvents.projectAssistantContent(
        message?.content,
        !this.sawPartialSinceMessageStart,
      ))
    } else if (obj.type === 'user') {
      chunks.push(...this.nativeToolEvents.projectUserMessage(obj))
    } else if (obj.type === 'result') {
      this.lastResult = obj
      this.sawPartialSinceMessageStart = false
      if (obj.is_error) {
        this.cliSessionId = options.previousSessionId
      } else {
        chunks.push(...this.nativeToolEvents.drainUnconfirmedResults())
        const usageChunk = claudeResultUsageChunk(obj, {
          source: 'claude_cli',
          model: this.model,
        })
        if (usageChunk) chunks.push(usageChunk)
      }
    }

    return chunks
  }

  private writeStructuredInput(proc: ChildProcess, payload: Record<string, unknown>) {
    const stdin = proc.stdin
    if (!stdin || stdin.destroyed) {
      throw new Error('Claude CLI stdin 不可用')
    }
    stdin.write(`${JSON.stringify(payload)}\n`)
  }
}
