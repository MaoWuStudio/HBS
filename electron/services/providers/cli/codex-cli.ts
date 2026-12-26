// SPDX-License-Identifier: MPL-2.0
/** Codex CLI Provider — bridges the runtime-owned Codex app-server protocol. */

import { spawn, type ChildProcess } from 'child_process'
import { createHash } from 'node:crypto'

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
  sanitizeCliStderr,
  scheduleExplicitCliTimeout,
  terminateChildProcess,
} from './process-utils'
import { createCodexHostManagedCliRuntime } from './host-managed-cli-runtime'
import { codexTokenUsageChunk } from './codex-usage'
import { readCodexRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import { projectStructuredPayloadForRenderer } from '@shared/runtime/rendererStructuredPayloadProjection'
import {
  mergeCodexNativeRuntimeSystemPrompt,
  normalizeCodexNativeRuntimeParams,
  resolveHostBoundCliWorkingDirectory,
} from './host-managed-runtime'
import { createRuntimeProcessLocaleGuard } from './runtime-locale-guard-port'
import { isProviderNativeToolsDisabled } from '../protocol/provider-native-tool-policy'
import {
  CodexAppServerTransport,
  type CodexAppServerProtocolNotification as ProtocolNotification,
  type CodexAppServerProtocolRequest as ProtocolRequest,
} from './codex-app-server-transport'

export { CodexAppServerTransport } from './codex-app-server-transport'

type JsonRecord = Record<string, unknown>
type ApprovalPolicy = 'untrusted' | 'on-request' | 'never'
type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
type NativeMcpObservation = {
  callId: string
  server: string
  tool: string
  progress?: string
}

interface CodexEffectiveRuntimePolicy {
  approvalPolicy: ApprovalPolicy
  sandboxMode: SandboxMode
}

function protocolRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : undefined
}

function normalizeApprovalPolicy(value: unknown): ApprovalPolicy | null {
  return value === 'untrusted' || value === 'on-request' || value === 'never' ? value : null
}

function normalizeSandboxMode(value: unknown): SandboxMode | null {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') {
    return value
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  switch ((value as JsonRecord).type) {
    case 'readOnly': return 'read-only'
    case 'workspaceWrite': return 'workspace-write'
    case 'dangerFullAccess': return 'danger-full-access'
    default: return null
  }
}

function readEffectiveRuntimePolicy(value: unknown): CodexEffectiveRuntimePolicy | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as JsonRecord
  const thread = record.thread as JsonRecord | undefined
  const approvalPolicy = normalizeApprovalPolicy(record.approvalPolicy ?? thread?.approvalPolicy)
  const sandboxMode = normalizeSandboxMode(
    record.sandboxPolicy ?? record.sandbox ?? thread?.sandboxPolicy ?? thread?.sandbox,
  )
  return approvalPolicy && sandboxMode ? { approvalPolicy, sandboxMode } : null
}

class AsyncChunkQueue {
  private readonly items: ChatChunk[] = []
  private readonly waiters: Array<(value: ChatChunk | null) => void> = []
  private closed = false

  push(item: ChatChunk) {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter(item)
    else this.items.push(item)
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter(null)
  }

  async shift(): Promise<ChatChunk | null> {
    const item = this.items.shift()
    if (item) return item
    if (this.closed) return null
    return await new Promise((resolve) => this.waiters.push(resolve))
  }
}

export class CodexCliProvider implements AIProvider {
  readonly name = 'codex-cli'
  readonly contextHistoryOwnership = 'provider_thread' as const
  private readonly processes = new Set<ChildProcess>()
  private model?: string
  private threadId: string | null = null
  private workspacePath: string | null = null
  private runtimeHomePath: string | null = null
  private runtimeIsolationMode: ProviderSessionState['runtimeIsolationMode'] | null = null
  private runtimeOwnerSessionId: string | null = null
  private readonly nativeCommandOutputByItemId = new Map<string, string>()
  private readonly nativeStartedItemTypeById = new Map<string, 'commandExecution' | 'fileChange'>()
  private activeRuntimePolicy: CodexEffectiveRuntimePolicy | null = null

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
  ): AsyncGenerator<ChatChunk> {
    const effectiveParams = normalizeCodexNativeRuntimeParams(params)
    let workingDirectory: string
    try {
      workingDirectory = this.resolveWorkingDirectory(effectiveParams)
    } catch (error) {
      yield { type: 'error', content: error instanceof Error ? error.message : String(error) }
      yield { type: 'done', content: '' }
      return
    }

    const previousState = {
      threadId: this.threadId,
      workspacePath: this.workspacePath,
      runtimeHomePath: this.runtimeHomePath,
      runtimeIsolationMode: this.runtimeIsolationMode,
      runtimeOwnerSessionId: this.runtimeOwnerSessionId,
    }
    if (this.workspacePath && !this.sameWorkspacePath(this.workspacePath, workingDirectory)) {
      this.threadId = null
    }
    const nativeToolsDisabled = isProviderNativeToolsDisabled(effectiveParams.hostProviderNativeToolPolicy)
    if (nativeToolsDisabled) {
      this.threadId = null
    }
    const resumeThreadId = !nativeToolsDisabled
      && this.runtimeOwnerSessionId
      && effectiveParams.sessionId === this.runtimeOwnerSessionId
      ? this.threadId
      : null
    const runtime = createCodexHostManagedCliRuntime({
      cwd: workingDirectory,
      sessionId: effectiveParams.sessionId,
      backendType: 'codex',
      providerName: this.name,
    })
    this.runtimeHomePath = runtime.homePath
    this.runtimeIsolationMode = runtime.isolationMode
    this.runtimeOwnerSessionId = effectiveParams.sessionId ?? null
    this.workspacePath = workingDirectory
    this.activeRuntimePolicy = null

    const executable = 'codex'
    const timeoutMs = resolveExplicitCliTimeoutMs(
      readCodexRuntimeConfig(effectiveParams.externalAgentConfig)?.timeoutMs,
    )
    let proc: ChildProcess
    try {
      await runtime.prepareShellCapabilities?.()
      const invocation = resolveCliSpawnCommand(executable, ['app-server', ...(runtime.configArgs ?? [])])
      const localeGuard = createRuntimeProcessLocaleGuard({ env: runtime.env })
      workingDirectory = this.resolveWorkingDirectory(effectiveParams)
      proc = spawn(invocation.command, invocation.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        cwd: workingDirectory,
        env: localeGuard.env,
      })
    } catch (error) {
      runtime.cleanup()
      this.restoreLocalState(previousState)
      yield { type: 'error', content: error instanceof Error ? error.message : String(error) }
      yield { type: 'done', content: '' }
      return
    }
    this.processes.add(proc)

    const abortHandler = () => terminateChildProcess(proc)
    if (effectiveParams.signal?.aborted) abortHandler()
    else effectiveParams.signal?.addEventListener('abort', abortHandler, { once: true })

    let stderrBuf = ''
    let exitCode: number | null = null
    let timedOut = false
    let turnCompleted = false
    let turnFailureMessage: string | null = null
    let protocolFailureMessage: string | null = null
    let runtimePolicyVerificationFailure: string | null = null
    let turnStartDispatched = false
    let turnStartConfirmed = false
    let candidateThreadId: string | null = null
    let turnId: string | null = null
    const pendingTurnNotifications: ProtocolNotification[] = []
    const streamedTextItems = new Set<string>()
    const streamedReasoningItems = new Set<string>()
    const activeMcpCalls = new Map<string, NativeMcpObservation>()
    const completedMcpCalls = new Set<string>()
    const queue = new AsyncChunkQueue()

    proc.stderr?.on('data', (data: Buffer) => {
      stderrBuf = appendCappedStderr(stderrBuf, data)
    })
    proc.on('error', (error) => {
      stderrBuf = appendCappedStderr(stderrBuf, error.message)
    })
    const timeoutHandle = scheduleExplicitCliTimeout(timeoutMs, () => {
      timedOut = true
      terminateChildProcess(proc)
      queue.close()
    })

    const onNotification = (message: ProtocolNotification) => {
      if (turnCompleted || runtimePolicyVerificationFailure || effectiveParams.signal?.aborted) return
      const payload = message.params ?? {}
      const settingsUpdated = message.method === 'thread/settings/updated'
      if (!settingsUpdated && !turnStartConfirmed) {
        // Turn notifications can arrive before the turn/start acknowledgment.
        // Only that acknowledgment can identify which turn we requested.
        if (turnStartDispatched) pendingTurnNotifications.push(message)
        return
      }
      if (candidateThreadId && payload.threadId !== undefined && payload.threadId !== candidateThreadId) return
      const turnEvent = message.method === 'turn/started' || message.method === 'turn/completed'
      const observedTurnId = turnEvent ? protocolRecord(payload.turn)?.id : payload.turnId
      if (turnId && observedTurnId !== undefined && observedTurnId !== turnId) return
      const mcpEvent = message.method === 'item/mcpToolCall/progress' || protocolRecord(payload.item)?.type === 'mcpToolCall'
      if ((turnEvent || mcpEvent) && (!turnId || payload.threadId !== candidateThreadId || observedTurnId !== turnId)) return

      for (const chunk of this.handleNotification(message, {
        streamedTextItems,
        streamedReasoningItems,
        activeMcpCalls,
        completedMcpCalls,
        onTurnCompleted: (failureMessage) => {
          turnCompleted = true
          turnFailureMessage = failureMessage
        },
        onRuntimePolicyReadback: (readback) => {
          try {
            this.confirmRuntimePolicyReadback(readback, effectiveParams, 'thread/settings/updated')
          } catch (error) {
            runtimePolicyVerificationFailure = error instanceof Error ? error.message : String(error)
            terminateChildProcess(proc)
            queue.close()
          }
        },
      })) {
        queue.push(chunk)
      }
      if (turnCompleted) queue.close()
    }

    let transport!: CodexAppServerTransport
    transport = new CodexAppServerTransport(proc, {
      onNotification,
      onServerRequest: (message) => {
        this.handleServerRequest(message, transport)
      },
      onProtocolWarning: (message) => {
        stderrBuf = appendCappedStderr(stderrBuf, message)
      },
      onProtocolFatal: (error) => {
        protocolFailureMessage = error.message
        terminateChildProcess(proc)
        queue.close()
      },
    })

    const closePromise = new Promise<number>((resolve) => {
      proc.on('close', (code) => {
        exitCode = code ?? 0
        queue.close()
        resolve(exitCode)
      })
    })

    try {
      await transport.request('initialize', {
        clientInfo: { name: 'HongBaoShu', version: '1.0.0' },
        capabilities: null,
      })
      transport.notify('initialized')

      if (resumeThreadId) {
        const result = await transport.request<JsonRecord>('thread/resume', this.buildThreadParams(
          effectiveParams,
          workingDirectory,
          runtime.shellDeveloperInstruction,
          resumeThreadId,
        ))
        const resumedThreadId = this.extractThreadId(result)
        if (!resumedThreadId || resumedThreadId !== resumeThreadId) {
          throw new Error('Codex app-server resume did not confirm the requested threadId')
        }
        this.confirmRuntimePolicyReadback(result, effectiveParams, 'thread/resume')
        candidateThreadId = resumedThreadId
      } else {
        const result = await transport.request<JsonRecord>('thread/start', this.buildThreadParams(
          effectiveParams,
          workingDirectory,
          runtime.shellDeveloperInstruction,
        ))
        this.confirmRuntimePolicyReadback(result, effectiveParams, 'thread/start')
        candidateThreadId = this.extractThreadId(result)
      }
      if (!candidateThreadId) throw new Error('Codex app-server 未返回 threadId')

      const turnParams = this.buildTurnParams(
        effectiveParams,
        workingDirectory,
        candidateThreadId,
        Boolean(resumeThreadId),
      )
      // The provider can admit the turn before its response arrives. A lost
      // or failed acknowledgement cannot establish that tools did not run.
      turnStartDispatched = true
      const started = await transport.request<JsonRecord>('turn/start', turnParams)
      turnStartConfirmed = true
      const acknowledgedTurnId = protocolRecord(started?.turn)?.id
      if (typeof acknowledgedTurnId !== 'string' || !acknowledgedTurnId.trim()) {
        throw new Error('Codex app-server 未返回 turnId')
      }
      turnId = acknowledgedTurnId
      this.threadId = nativeToolsDisabled ? null : candidateThreadId
      for (const notification of pendingTurnNotifications.splice(0)) onNotification(notification)

      while (true) {
        const chunk = await queue.shift()
        if (!chunk) break
        yield chunk
      }

      if (runtimePolicyVerificationFailure) {
        terminateChildProcess(proc)
        await closePromise
        for (const chunk of this.drainUnconfirmedNativeToolResults(activeMcpCalls)) yield chunk
        yield { type: 'error', content: runtimePolicyVerificationFailure }
        return
      }

      if (turnCompleted) {
        terminateChildProcess(proc)
        await closePromise
        if (turnFailureMessage) yield { type: 'error', content: turnFailureMessage }
        else yield { type: 'done', content: '' }
        return
      }

      await closePromise
      for (const chunk of this.drainUnconfirmedNativeToolResults(activeMcpCalls)) yield chunk
      const sanitizedStderr = sanitizeCliStderr('codex', stderrBuf)
      if (protocolFailureMessage) {
        yield { type: 'error', content: protocolFailureMessage }
      } else if (timedOut && timeoutMs !== null) {
        yield { type: 'error', content: `Codex CLI 超时（>${Math.round(timeoutMs / 1000)}s）` }
      } else if (sanitizedStderr) {
        yield { type: 'error', content: `Codex CLI 退出码 ${exitCode ?? 0}: ${sanitizedStderr}` }
      } else {
        yield { type: 'error', content: `Codex CLI 退出码 ${exitCode ?? 0}` }
      }
      yield { type: 'done', content: '' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const sanitizedStderr = sanitizeCliStderr('codex', stderrBuf)
      if (!turnStartConfirmed) this.threadId = null
      if (
        allowResumeFallback
        && resumeThreadId
        && !turnStartDispatched
        && !timedOut
        && !effectiveParams.signal?.aborted
      ) {
        this.threadId = null
        terminateChildProcess(proc)
        await closePromise.catch(() => undefined)
        yield* this.sendMessageInternal(effectiveParams, false)
        return
      }
      terminateChildProcess(proc)
      await closePromise.catch(() => undefined)
      for (const chunk of this.drainUnconfirmedNativeToolResults(activeMcpCalls)) yield chunk
      yield {
        type: 'error',
        content: sanitizedStderr ? `${message}: ${sanitizedStderr}` : message,
      }
      yield { type: 'done', content: '' }
    } finally {
      effectiveParams.signal?.removeEventListener('abort', abortHandler)
      if (timeoutHandle) clearTimeout(timeoutHandle)
      this.processes.delete(proc)
      this.nativeCommandOutputByItemId.clear()
      this.nativeStartedItemTypeById.clear()
      try {
        runtime.cleanup()
      } catch (error) {
        console.warn('[CodexCli] runtime cleanup failed:', error)
      }
    }
  }

  stop() {
    for (const proc of this.processes) terminateChildProcess(proc)
    this.processes.clear()
  }

  destroy() {
    this.stop()
    this.threadId = null
    this.workspacePath = null
    this.runtimeHomePath = null
    this.runtimeIsolationMode = null
    this.runtimeOwnerSessionId = null
    this.nativeCommandOutputByItemId.clear()
    this.nativeStartedItemTypeById.clear()
    this.activeRuntimePolicy = null
  }

  getSessionState(): ProviderSessionState | null {
    if (!this.threadId) return null
    return {
      provider: this.name,
      backendType: 'codex',
      model: this.model,
      resumeToken: this.threadId,
      ...(this.workspacePath ? { workspacePath: this.workspacePath } : {}),
      ...(this.runtimeHomePath ? { runtimeHomePath: this.runtimeHomePath } : {}),
      ...(this.runtimeIsolationMode ? { runtimeIsolationMode: this.runtimeIsolationMode } : {}),
      ...(this.runtimeOwnerSessionId ? { runtimeOwnerSessionId: this.runtimeOwnerSessionId } : {}),
    }
  }

  restoreSessionState(state: ProviderSessionState | null) {
    if (state?.provider !== this.name || typeof state.resumeToken !== 'string' || !state.resumeToken) {
      return
    }
    this.threadId = state.resumeToken
    this.workspacePath = typeof state.workspacePath === 'string' ? state.workspacePath : null
    this.runtimeHomePath = typeof state.runtimeHomePath === 'string' ? state.runtimeHomePath : null
    this.runtimeIsolationMode = state.runtimeIsolationMode ?? null
    this.runtimeOwnerSessionId = typeof state.runtimeOwnerSessionId === 'string'
      ? state.runtimeOwnerSessionId
      : null
  }

  private restoreLocalState(state: Readonly<{
    threadId: string | null
    workspacePath: string | null
    runtimeHomePath: string | null
    runtimeIsolationMode: ProviderSessionState['runtimeIsolationMode'] | null
    runtimeOwnerSessionId: string | null
  }>) {
    this.threadId = state.threadId
    this.workspacePath = state.workspacePath
    this.runtimeHomePath = state.runtimeHomePath
    this.runtimeIsolationMode = state.runtimeIsolationMode
    this.runtimeOwnerSessionId = state.runtimeOwnerSessionId
  }

  private resolveWorkingDirectory(params: ChatParams): string {
    return resolveHostBoundCliWorkingDirectory(params)
  }

  private sameWorkspacePath(left: string, right: string) {
    const normalize = (value: string) => value
      .trim()
      .replace(/[\\/]+$/, '')
      .toLocaleLowerCase('en-US')
    return normalize(left) === normalize(right)
  }

  private buildThreadParams(
    params: ChatParams,
    cwd: string,
    shellDeveloperInstruction?: string,
    threadId?: string,
  ): Record<string, unknown> {
    const model = readCodexRuntimeConfig(params.externalAgentConfig)?.model || params.model || this.model
    const nativeToolsDisabled = isProviderNativeToolsDisabled(params.hostProviderNativeToolPolicy)
    const developerInstructions = this.buildSystemPrompt(params, shellDeveloperInstruction)
    return {
      ...(threadId ? { threadId } : {}),
      ...(model ? { model } : {}),
      cwd,
      approvalPolicy: 'never',
      sandbox: nativeToolsDisabled ? 'read-only' : 'workspace-write',
      ...(nativeToolsDisabled ? {
        ephemeral: true,
        config: {
          'features.shell_tool': false,
          'features.unified_exec': false,
          'features.view_image': false,
          'features.web_search': false,
          'features.collab': false,
          'features.apps': false,
          'features.plugins': false,
          web_search: 'disabled',
          experimental_request_user_input: false,
          update_plan: false,
        },
      } : {}),
      experimentalRawEvents: false,
      developerInstructions: developerInstructions ?? '',
    }
  }

  private expectedRuntimePolicy(params: ChatParams): CodexEffectiveRuntimePolicy {
    return {
      approvalPolicy: 'never',
      sandboxMode: isProviderNativeToolsDisabled(params.hostProviderNativeToolPolicy)
        ? 'read-only'
        : 'workspace-write',
    }
  }

  private confirmRuntimePolicyReadback(
    readback: unknown,
    params: ChatParams,
    phase: 'thread/start' | 'thread/resume' | 'thread/settings/updated',
  ) {
    const expected = this.expectedRuntimePolicy(params)
    const actual = readEffectiveRuntimePolicy(readback)
    if (!actual) {
      throw new Error(
        `Codex app-server ${phase} did not return a complete effective approval/sandbox policy.`,
      )
    }
    if (
      actual.approvalPolicy !== expected.approvalPolicy
      || actual.sandboxMode !== expected.sandboxMode
    ) {
      throw new Error(
        `Codex app-server ${phase} did not accept the requested runtime policy `
        + `(approval=${expected.approvalPolicy}, sandbox=${expected.sandboxMode}).`,
      )
    }
    this.activeRuntimePolicy = actual
  }

  private buildTurnParams(
    params: ChatParams,
    cwd: string,
    threadId: string,
    resumedExistingThread: boolean,
  ): Record<string, unknown> {
    const model = readCodexRuntimeConfig(params.externalAgentConfig)?.model || params.model || this.model
    const nativeToolsDisabled = isProviderNativeToolsDisabled(params.hostProviderNativeToolPolicy)
    const effort = this.resolveReasoningEffort(params)
    return {
      threadId,
      input: [{ type: 'text', text: this.buildPrompt(params, resumedExistingThread), text_elements: [] }],
      cwd,
      approvalPolicy: 'never',
      sandboxPolicy: nativeToolsDisabled
        ? { type: 'readOnly', networkAccess: false }
        : {
            type: 'workspaceWrite',
            writableRoots: [cwd],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  }

  private buildPrompt(params: ChatParams, resumedExistingThread: boolean) {
    if (resumedExistingThread) {
      return (params.messages.at(-1)?.content ?? '').trim()
    }
    return params.messages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`)
      .join('\n\n')
      .trim()
  }

  private buildSystemPrompt(params: ChatParams, shellDeveloperInstruction?: string) {
    const prompt = mergeCodexNativeRuntimeSystemPrompt(params.systemPrompt)
    const shellInstruction = shellDeveloperInstruction?.trim()
    return shellInstruction
      ? `${prompt?.trim() ?? ''}\n\n${shellInstruction}`.trim()
      : prompt
  }

  private resolveReasoningEffort(params: ChatParams): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null {
    switch (readCodexRuntimeConfig(params.externalAgentConfig)?.reasoningLevel) {
      case 'none': return null
      case 'minimal': return 'minimal'
      case 'low': return 'low'
      case 'high': return 'high'
      case 'xhigh': return 'xhigh'
      case 'max': return 'max'
      case 'medium':
      default: return 'medium'
    }
  }

  private extractThreadId(result: JsonRecord | null | undefined): string | null {
    const thread = result?.thread
    return thread && typeof thread === 'object' && typeof (thread as JsonRecord).id === 'string'
      ? (thread as JsonRecord).id as string
      : null
  }

  private handleServerRequest(message: ProtocolRequest, transport: CodexAppServerTransport) {
    if (
      message.method === 'item/commandExecution/requestApproval'
      || message.method === 'item/fileChange/requestApproval'
      || message.method === 'execCommandApproval'
      || message.method === 'applyPatchApproval'
    ) {
      // Normal external-agent turns use Codex's workspace-write sandbox with
      // approvalPolicy=never. An unexpected approval request cannot acquire a
      // second, HBS-owned authority channel, so it is declined in-band.
      transport.respond(message.id, {
        decision: 'decline',
        message: 'The runtime requested approval outside its bound no-prompt workspace sandbox.',
      })
      return
    }
    transport.respondError(message.id, -32601, `Unsupported Codex app-server request: ${message.method}`)
  }

  private handleNotification(
    message: ProtocolNotification,
    hooks: Readonly<{
      streamedTextItems: Set<string>
      streamedReasoningItems: Set<string>
      activeMcpCalls: Map<string, NativeMcpObservation>
      completedMcpCalls: Set<string>
      onTurnCompleted: (failureMessage: string | null) => void
      onRuntimePolicyReadback: (readback: JsonRecord) => void
    }>,
  ): ChatChunk[] {
    const params = (message.params ?? {}) as JsonRecord
    switch (message.method) {
      case 'turn/started':
        return [{ type: 'metadata', content: '', meta: { providerStats: { source: 'codex_cli', phase: '准备回答' } } }]
      case 'item/agentMessage/delta': {
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) return []
        if (itemId) hooks.streamedTextItems.add(itemId)
        return [{ type: 'text', content: delta }]
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) return []
        if (itemId) hooks.streamedReasoningItems.add(itemId)
        return [{ type: 'thinking', content: delta }]
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (itemId && delta) {
          const previous = this.nativeCommandOutputByItemId.get(itemId) ?? ''
          this.nativeCommandOutputByItemId.set(itemId, `${previous}${delta}`)
        }
        return []
      }
      case 'item/mcpToolCall/progress': {
        if (typeof params.itemId !== 'string' || typeof params.message !== 'string' || !params.message.trim()) return []
        const call = hooks.activeMcpCalls.get(params.itemId)
        if (!call) return []
        const progress = projectStructuredPayloadForRenderer(params.message)
        if (typeof progress !== 'string' || progress === call.progress) return []
        call.progress = progress
        return [{ type: 'tool_progress', content: '', callId: call.callId, progress: { kind: 'codex_mcp', message: progress } }]
      }
      case 'thread/tokenUsage/updated': {
        const chunk = codexTokenUsageChunk(params.tokenUsage, {
          providerRequestId: typeof params.turnId === 'string' ? params.turnId : undefined,
        })
        return chunk ? [chunk] : []
      }
      case 'thread/settings/updated': {
        const settings = params.threadSettings
        if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
          hooks.onRuntimePolicyReadback(settings as JsonRecord)
        }
        return []
      }
      case 'item/started': {
        const item = protocolRecord(params.item)
        if (item?.type === 'mcpToolCall') return this.buildMcpChunks(item, params, hooks.activeMcpCalls, hooks.completedMcpCalls, false)
        const chunk = this.buildItemStartedChunk(item)
        return chunk ? [chunk] : []
      }
      case 'item/completed': {
        const item = protocolRecord(params.item)
        if (item?.type === 'mcpToolCall') return this.buildMcpChunks(item, params, hooks.activeMcpCalls, hooks.completedMcpCalls, true)
        return this.buildCompletedChunks(
          item,
          hooks.streamedTextItems,
          hooks.streamedReasoningItems,
        )
      }
      case 'turn/completed': {
        const turn = protocolRecord(params.turn)
        const error = protocolRecord(turn?.error)?.message
        const failure = turn?.status === 'completed' ? null : typeof error === 'string' && error.trim()
          ? error
          : turn?.status === 'interrupted' ? 'Codex 本轮执行中断' : 'Codex 本轮执行失败'
        const chunks = this.drainUnconfirmedNativeToolResults(hooks.activeMcpCalls)
        hooks.onTurnCompleted(failure)
        return chunks
      }
      case 'turn/plan/updated': {
        const plan = Array.isArray(params.plan) ? params.plan : []
        return [{
          type: 'metadata',
          content: '',
          meta: {
            codexTurnPlan: {
              source: 'codex_turn_plan',
              explanation: typeof params.explanation === 'string' ? params.explanation : null,
              plan: plan.map((entry) => {
                const item = entry as JsonRecord
                return {
                  step: typeof item.step === 'string' ? item.step : '',
                  status: typeof item.status === 'string' ? item.status : 'pending',
                }
              }),
            },
          },
        }]
      }
      default:
        return []
    }
  }

  private buildMcpChunks(
    item: JsonRecord,
    params: JsonRecord,
    activeCalls: Map<string, NativeMcpObservation>,
    completedCalls: Set<string>,
    terminal: boolean,
  ): ChatChunk[] {
    const { id, server, tool, status } = item
    if (typeof id !== 'string' || !id.trim() || typeof server !== 'string' || !server.trim()
      || typeof tool !== 'string' || !tool.trim() || completedCalls.has(id)) return []
    if (terminal && status !== 'completed' && status !== 'failed') return []
    const active = activeCalls.get(id)
    if (active && (active.server !== server || active.tool !== tool)) return []
    const callId = active?.callId ?? `codex_mcp:${createHash('sha256').update(JSON.stringify([params.threadId, params.turnId, id])).digest('hex')}`
    const chunks: ChatChunk[] = []
    if (!active) {
      const projected = projectStructuredPayloadForRenderer(item.arguments)
      chunks.push({
        type: 'tool_call',
        content: '',
        callId,
        toolName: `Codex MCP (${server}/${tool})`,
        arguments: protocolRecord(projected) ?? { value: projected },
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      })
      activeCalls.set(id, { callId, server, tool })
    }
    if (!terminal) return chunks

    activeCalls.delete(id)
    completedCalls.add(id)
    const payload = protocolRecord(item.result)
    const error = protocolRecord(item.error)?.message
    const errorMessage = status === 'failed'
      ? typeof error === 'string' && error.trim()
        ? error
        : 'Codex native MCP tool failed.'
      : undefined
    const result = {
      executionProvenance: 'provider_observed' as const,
      providerName: 'codex_cli',
      server, tool, status,
      ...(payload ? protocolRecord(projectStructuredPayloadForRenderer({
        content: payload.content, structuredContent: payload.structuredContent,
      })) : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? { durationMs: item.durationMs }
        : {}),
    }
    chunks.push({
      type: 'tool_result',
      content: '',
      callId,
      success: status === 'completed',
      result,
      resultJson: JSON.stringify(result),
      ...(errorMessage ? { error: errorMessage } : {}),
      executionProvenance: 'provider_observed',
      providerName: 'codex_cli',
    })
    return chunks
  }

  private buildItemStartedChunk(item?: JsonRecord): ChatChunk | null {
    if (!item || typeof item.type !== 'string' || typeof item.id !== 'string') return null
    if (item.type === 'commandExecution' && typeof item.command === 'string' && item.command) {
      this.nativeStartedItemTypeById.set(item.id, 'commandExecution')
      return {
        type: 'tool_call',
        content: '',
        callId: item.id,
        toolName: 'codex_shell',
        arguments: {
          command: item.command,
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
        },
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      }
    }
    if (item.type === 'fileChange') {
      this.nativeStartedItemTypeById.set(item.id, 'fileChange')
      return {
        type: 'tool_call',
        content: '',
        callId: item.id,
        toolName: 'codex_apply_patch',
        arguments: { changes: this.projectCodexFileChanges(item.changes) },
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      }
    }
    return null
  }

  private buildCompletedChunks(
    item: JsonRecord | undefined,
    streamedTextItems: Set<string>,
    streamedReasoningItems: Set<string>,
  ): ChatChunk[] {
    if (!item || typeof item.type !== 'string' || typeof item.id !== 'string') return []
    if (item.type === 'commandExecution') {
      this.nativeStartedItemTypeById.delete(item.id)
      const status = typeof item.status === 'string' ? item.status : 'failed'
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
      const success = status === 'completed' && (exitCode === null || exitCode === 0)
      const output = typeof item.aggregatedOutput === 'string'
        ? item.aggregatedOutput
        : this.nativeCommandOutputByItemId.get(item.id) ?? ''
      this.nativeCommandOutputByItemId.delete(item.id)
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: 'codex_cli',
        ...(this.activeRuntimePolicy ? { effectiveRuntimePolicy: this.activeRuntimePolicy } : {}),
        status,
        output,
        exitCode,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
      }
      return [{
        type: 'tool_result',
        content: '',
        callId: item.id,
        success,
        result,
        resultJson: JSON.stringify(result),
        ...(!success ? { error: `Codex native command ${status}.` } : {}),
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      }]
    }
    if (item.type === 'fileChange') {
      this.nativeStartedItemTypeById.delete(item.id)
      const status = typeof item.status === 'string' ? item.status : 'failed'
      const success = status === 'completed'
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: 'codex_cli',
        ...(this.activeRuntimePolicy ? { effectiveRuntimePolicy: this.activeRuntimePolicy } : {}),
        status,
        changes: this.projectCodexFileChanges(item.changes),
      }
      return [{
        type: 'tool_result',
        content: '',
        callId: item.id,
        success,
        result,
        resultJson: JSON.stringify(result),
        ...(!success ? { error: `Codex native file change ${status}.` } : {}),
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      }]
    }
    if (item.type === 'agentMessage' && !streamedTextItems.has(item.id)) {
      return typeof item.text === 'string' && item.text ? [{ type: 'text', content: item.text }] : []
    }
    if (item.type === 'reasoning' && !streamedReasoningItems.has(item.id)) {
      const summary = Array.isArray(item.summary) ? item.summary.filter((part): part is string => typeof part === 'string') : []
      const content = Array.isArray(item.content) ? item.content.filter((part): part is string => typeof part === 'string') : []
      const text = [...summary, ...content].join('\n').trim()
      return text ? [{ type: 'thinking', content: text }] : []
    }
    return []
  }

  private projectCodexFileChanges(value: unknown) {
    if (!Array.isArray(value)) return []
    const projected: Array<{ path: string, kind?: string, diff?: string }> = []
    for (const candidate of value) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
      const change = candidate as JsonRecord
      if (typeof change.path !== 'string' || !change.path.trim()) continue
      projected.push({
        path: change.path,
        ...(typeof change.kind === 'string' ? { kind: change.kind } : {}),
        ...(typeof change.diff === 'string' ? { diff: change.diff } : {}),
      })
    }
    return projected
  }

  private drainUnconfirmedNativeToolResults(activeMcpCalls: Map<string, NativeMcpObservation>): ChatChunk[] {
    const chunks: ChatChunk[] = []
    for (const [callId, itemType] of this.nativeStartedItemTypeById.entries()) {
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: 'codex_cli',
        status: 'provider_outcome_unconfirmed',
        reasonCode: 'provider_outcome_unconfirmed',
        itemType,
        ...(itemType === 'commandExecution'
          ? { output: this.nativeCommandOutputByItemId.get(callId) ?? '', exitCode: null }
          : {}),
      }
      chunks.push({
        type: 'tool_result',
        content: '',
        callId,
        success: false,
        result,
        resultJson: JSON.stringify(result),
        error: 'Codex provider-native tool outcome is unconfirmed.',
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      })
    }
    for (const { callId, server, tool } of activeMcpCalls.values()) {
      const result = {
        executionProvenance: 'provider_observed' as const,
        providerName: 'codex_cli',
        status: 'provider_outcome_unconfirmed',
        reasonCode: 'provider_outcome_unconfirmed',
        itemType: 'mcpToolCall',
        server, tool,
      }
      chunks.push({
        type: 'tool_result',
        content: '',
        callId,
        success: false,
        result,
        resultJson: JSON.stringify(result),
        error: 'Codex provider-native tool outcome is unconfirmed.',
        executionProvenance: 'provider_observed',
        providerName: 'codex_cli',
      })
    }
    activeMcpCalls.clear()
    this.nativeStartedItemTypeById.clear()
    this.nativeCommandOutputByItemId.clear()
    return chunks
  }
}
