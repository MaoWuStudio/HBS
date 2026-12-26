// SPDX-License-Identifier: MPL-2.0
import type { LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import { net } from 'electron'
import { randomUUID } from 'node:crypto'
import { createHarnessCore, type HarnessToolExecutionContext, type HarnessToolResult, type JsonObject } from '@hongbaoshu/harness-core'
import { parseLocalModelManagementRequest, type LocalModelInfo, type LocalModelInventory, type LocalModelVerification } from '@shared/contracts/localModelManagement'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import type { SettingsExecutionContext } from '../../config/app-settings-service'
import { currentProviderManagementService } from '../../config/provider-management'

export interface LocalModelContext extends SettingsExecutionContext {
  invokeTool?: HarnessToolExecutionContext['invokeTool']
  availableToolNames?: readonly string[]
  workspacePath?: string | null
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const quotePowerShell = (value: string) => `'${value.replaceAll("'", "''")}'`
const quotePosix = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

class OllamaRequestRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OllamaRequestRejectedError'
  }
}

function sanitizeOllamaErrorMessage(error: unknown): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : ''
  const trimmed = raw.trim()
  if (!trimmed) return 'ollama_operation_failed'
  return trimmed
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, '[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token|secret)=)[^&\s"']+/giu, '$1[REDACTED]')
}

/** Fixed Ollama commands are child calls of the existing Harness execution owner. No raw spawn path. */
export class OllamaManagementService {
  private readonly servers = new Map<string, number>()
  constructor(private readonly fetch: typeof globalThis.fetch = (...args) => (net.fetch as unknown as typeof globalThis.fetch)(...args), private readonly platform = process.platform) {}
  private key(session: string, endpoint: string) { return JSON.stringify([session, endpoint]) }
  private async json(endpoint: string, path: string, signal?: AbortSignal, body?: Record<string, unknown>) {
    const response = await this.fetch(endpoint + path, { method: body ? 'POST' : 'GET', redirect: 'error', signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    if (!response.ok) {
      let detail = ''
      try {
        const rawText = (await response.text()).trim()
        if (rawText) {
          try {
            const parsed: unknown = JSON.parse(rawText)
            detail = record(parsed) && typeof parsed.error === 'string' ? parsed.error.trim() : rawText.slice(0, 400)
          } catch {
            detail = rawText.slice(0, 400)
          }
        }
      } catch {
        // Ignore unreadable error response body.
      }
      throw new OllamaRequestRejectedError(detail ? `ollama_http_${response.status}: ${detail}` : `ollama_http_${response.status}`)
    }
    const result: unknown = await response.json()
    if (!record(result)) throw new Error('ollama_response_invalid')
    if (typeof result.error === 'string') {
      const detail = result.error.trim()
      throw new OllamaRequestRejectedError(detail ? `ollama_operation_rejected: ${detail}` : 'ollama_operation_rejected')
    }
    return result
  }
  private async command(name: 'exec_command' | 'control_command', args: JsonObject, context: LocalModelContext) {
    context.assertCurrent()
    if (!context.invokeTool || !context.availableToolNames?.includes(name)) throw new Error('ollama_command_tool_unavailable')
    const callId = `local_model_${randomUUID()}`
    const result = await context.invokeTool({ id: callId, name, arguments: args, argumentsJson: JSON.stringify(args) }, context.signal)
    return { result, callId, data: record(result.metadata?.hbsProgramData) ? result.metadata.hbsProgramData : undefined }
  }
  private commandView(result: HarnessToolResult, callId: string, data: Record<string, unknown> | undefined) {
    return { status: result.status === 'indeterminate' ? 'completion_unknown' : result.status, command: {
      status: result.status, content: result.content, ...(data ? { data } : {}), resultRef: `tool-result:${callId}`,
    } }
  }
  async execute(raw: unknown, context: LocalModelContext) {
    let dispatched = false
    try {
      context.assertCurrent()
      const input = parseLocalModelManagementRequest(structuredClone(raw)), url = new URL(input.endpoint)
      if (!isLoopbackProviderEndpoint(url.href) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('ollama_local_endpoint_required')
      const endpoint = url.origin, key = this.key(context.sessionId, endpoint)
      if (input.action === 'connect') {
        const providers = currentProviderManagementService()
        if (!providers) throw new Error('provider_management_unavailable')
        return await providers.execute({ action: 'configure', provider: input.provider!, displayName: 'Ollama', baseUrl: endpoint + '/v1', authType: 'api_key', ...(input.model ? { model: input.model } : {}) }, context)
      }
      if (input.action === 'status') {
        const [version, downloaded, running] = await Promise.all(['/api/version', '/api/tags', '/api/ps'].map(path => this.json(endpoint, path, context.signal)))
        if (typeof version?.version !== 'string' || !Array.isArray(downloaded?.models) || !Array.isArray(running?.models)) throw new Error('ollama_response_invalid')
        const models = (value: unknown): LocalModelInfo[] => Array.isArray(value) ? value.filter(record).map(model => ({
          ...(typeof model.name === 'string' ? { name: model.name } : {}), ...(typeof model.model === 'string' ? { model: model.model } : {}),
          ...(typeof model.size === 'number' ? { size: model.size } : {}), ...(typeof model.digest === 'string' ? { digest: model.digest } : {}),
          ...(typeof model.size_vram === 'number' ? { sizeVram: model.size_vram } : {}), ...(typeof model.expires_at === 'string' ? { expiresAt: model.expires_at } : {}),
        })) : []
        return { status: 'completed', endpoint, ...(typeof version?.version === 'string' ? { version: version.version } : {}), models: models(downloaded?.models), loadedModels: models(running?.models), serverOwned: this.servers.has(key), ...(this.servers.has(key) ? { serverSessionId: this.servers.get(key)! } : {}) } satisfies LocalModelInventory
      }
      if (input.action === 'start_server' || input.action === 'pull') {
        if (input.action === 'start_server') {
          const available = await this.json(endpoint, '/api/version', context.signal).catch(() => undefined)
          context.assertCurrent()
          if (available) return { status: 'completed', endpoint, serverRunning: true, serverOwned: this.servers.has(key), modelDirectoryApplied: false, message: '已有服务正在运行；模型目录沿用该服务的设置，未启动或接管其他进程。' }
        }
        const quote = this.platform === 'win32' ? quotePowerShell : quotePosix
        const env = { OLLAMA_HOST: endpoint, ...(input.modelDirectory ? { OLLAMA_MODELS: input.modelDirectory } : {}) }
        const command = `${this.platform === 'win32' ? '& ' : ''}${quote(input.executable ?? 'ollama')} ${input.action === 'start_server' ? 'serve' : `pull ${quote(input.model!)}`}`
        const cmd = this.platform === 'win32' ? Object.entries(env).map(([name, value]) => `$env:${name}=${quote(value)}`).join('\n') + '\n' + command
          : Object.entries(env).map(([name, value]) => `${name}=${quote(value)}`).join(' ') + ' ' + command
        const { result, callId, data } = await this.command('exec_command', { cmd, shell: this.platform === 'win32' ? 'powershell' : 'bash', login: false,
          ...(context.workspacePath ? { workdir: context.workspacePath } : {}), tty: input.action === 'start_server', yield_time_ms: 10000 }, context)
        if (input.action === 'start_server' && result.status === 'completed' && data?.status === 'backgrounded' && typeof data.session_id === 'number') this.servers.set(key, data.session_id)
        return { ...this.commandView(result, callId, data), endpoint, operation: input.action, verification: 'not_tested' }
      }
      if (input.action === 'stop_server') {
        const sessionId = this.servers.get(key)
        if (!sessionId) throw new Error('ollama_server_not_owned_by_session')
        const { result, callId, data } = await this.command('control_command', { session_id: sessionId, chars: '\u0003', yield_time_ms: 1000 }, context)
        if (data?.exit_code !== undefined && data.exit_code !== null) this.servers.delete(key)
        return { ...this.commandView(result, callId, data), endpoint, serverStopped: !this.servers.has(key) }
      }
      const approval = await context.approve([{ key: `localModel.${input.action}`, label: `Ollama · ${input.action}`, before: null,
        after: { endpoint, model: input.model! } }], false)
      if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', message: approval.message }
      context.assertCurrent()
      dispatched = true
      if (input.action === 'verify') return await verifyLocalModel(endpoint, input.model!, context.signal)
      const result = await this.json(endpoint, '/api/generate', context.signal, { model: input.model, stream: false, keep_alive: input.action === 'stop_model' ? 0 : '5m' })
      context.assertCurrent()
      const running = await this.json(endpoint, '/api/ps', context.signal)
      if (!Array.isArray(running.models)) throw new Error('ollama_response_invalid')
      const loaded = running.models.some(model => record(model) && [input.model, input.model + ':latest'].includes(String(model.name)))
      return { status: 'completed', endpoint, model: input.model, operation: input.action, requestCompleted: result.done === true, modelLoaded: loaded,
        verified: input.action === 'stop_model' ? !loaded : loaded }
    } catch (error) {
      const rejected = error instanceof OllamaRequestRejectedError
        || (error instanceof Error && /^ollama_(http_\d+|operation_rejected)(?:\b|:)/i.test(error.message))
      return { status: dispatched && !rejected ? 'completion_unknown' : context.signal?.aborted ? 'cancelled' : 'failed', message: sanitizeOllamaErrorMessage(error),
        ...(dispatched && !rejected ? { nextAction: 'Read status before retrying; the server may have completed the operation.' } : {}) }
    }
  }
}

export async function verifyLocalModel(endpoint: string, model: string, signal?: AbortSignal, settings?: LocalRuntimeSettings) {
  const sessionId = `local-model-probe-${randomUUID()}`, token = `hbs-${randomUUID()}`
  const provider = new OpenAICompatibleProvider({ provider: 'ollama', baseUrl: endpoint + '/v1', model, keyless: true,
    ...(settings && { localRuntime: settings, localOnly: true }) })
  let toolCalls = 0, terminal = '', finalText = ''
  const core = createHarnessCore({ model: provider.harnessModel, compactor: null, tools: [{ name: 'hbs_probe', description: 'Return the verification token. Call once.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: () => {
      toolCalls += 1
      return { status: 'completed', content: [{ type: 'text', text: token }] }
    } }] })
  const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000)
  try {
    for await (const event of core.runTurn({ sessionId, modelId: model, signal: probeSignal, maxOutputTokens: 1024,
      message: [{ type: 'text', text: 'Call hbs_probe once. Then respond with exactly the token returned by the tool. Do not invent it or add explanations.' }] })) {
      terminal = event.type
      if (event.type === 'turn_completed') finalText = event.session.messages.filter(message => message.role === 'assistant').at(-1)?.content.filter(part => part.type === 'text').map(part => part.text).join('') ?? ''
    }
    return { status: 'completed', verification: { model, endpoint, harnessCompleted: terminal === 'turn_completed', toolCalled: toolCalls > 0, toolResultConsumed: finalText.includes(token),
      ok: terminal === 'turn_completed' && toolCalls > 0 && finalText.includes(token) } satisfies LocalModelVerification }
  } finally { provider.destroy() }
}

export const ollamaManagement = new OllamaManagementService()
