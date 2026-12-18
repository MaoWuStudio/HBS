// SPDX-License-Identifier: MPL-2.0
/**
 * Provider Manager — 管理和切换 AI Provider
 *
 * 根据 backendType 或 provider 名称自动选择正确的后端：
 * - claude_code → 始终走 Claude Code CLI 包装模式
 * - codex → provider-native Codex Agent Runtime
 * - grok_build → third-party Grok Build CLI runtime
 * - openai-codex → OpenAI Codex OAuth 订阅通道
 * - native_agent + API Key → Anthropic SDK 或 OpenAI SDK（直接调 API）
 */

import { createHash } from 'crypto'
import path from 'node:path'

import type {
  ChatParams,
  ChatChunk,
  HostRuntimeCapabilityRejection,
  ProviderConfig,
} from './types'
import { projectProviderPromptPayload } from '../providers/protocol/provider-prompt-payload'
import {
  bindRuntimeCapabilityExecutionToHost,
} from '../harness/runtime-control/runtime-capability-host-binding'
import { projectProviderRuntimeCapabilityReference } from './provider-runtime-capability-reference'
import { RuntimeCapabilityExecutionReceiptRegistry } from './runtime-capability-execution-receipt'

export const CLAUDE_PERSISTENT_PROVIDER_NAME = 'claude-code-persistent-cli'
export const CLAUDE_CLI_PROVIDER_NAME = 'claude-code-cli'
export const CLAUDE_PERSISTENT_DEBUG = process.env.HBS_DEBUG_CLAUDE_PERSISTENT === '1'

export function sameHostWorkspacePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

export function directApiProviderCacheKey(provider: string, sessionId?: string): string {
  return `direct-api:${createHash('sha256').update(JSON.stringify([
    provider.trim().toLowerCase(),
    sessionId ?? null,
  ])).digest('hex')}`
}

export function snapshotDirectApiProviderConfig(config: Readonly<ProviderConfig>): Readonly<ProviderConfig> {
  return Object.freeze({
    ...config,
    ...(config.modelProtocols
      ? { modelProtocols: Object.freeze({ ...config.modelProtocols }) }
      : {}),
    ...(config.oauthCredentials
      ? { oauthCredentials: Object.freeze({ ...config.oauthCredentials }) }
      : {}),
    ...(config.providerToolResultBudget
      ? { providerToolResultBudget: Object.freeze({ ...config.providerToolResultBudget }) }
      : {}),
    ...(config.visionMediaTypesOverride !== undefined
      ? { visionMediaTypesOverride: Object.freeze([...config.visionMediaTypesOverride]) }
      : {}),
  })
}

function fingerprintOpenAICompatibleProviderEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) throw new Error('Endpoint must not be empty.')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Endpoint must be an absolute URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Endpoint must use http or https.')
  }
  url.username = ''
  url.password = ''
  url.hash = ''
  if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '') || '/'
  return `sha256:${createHash('sha256').update(url.toString()).digest('hex')}`
}

export function createOpenAICompatibleProviderCredentialKeyId(input: Readonly<{
  provider: string
  endpoint: string
} & (
  | { authenticationMethod: 'bearer_api_key'; credential: string }
  // Host-approved keyless local endpoint: a distinct principal from any key on the same endpoint.
  | { authenticationMethod: 'none' }
)>) {
  const provider = input.provider.trim().toLowerCase()
  const credential = input.authenticationMethod === 'bearer_api_key' ? input.credential : ''
  if (!provider || (input.authenticationMethod === 'bearer_api_key' && !credential)) {
    throw new Error('OpenAI-compatible credential identity requires a provider and credential.')
  }
  const endpointFingerprint = fingerprintOpenAICompatibleProviderEndpoint(input.endpoint)
  const endpointUrl = new URL(input.endpoint.trim())
  const canonicalBinding = JSON.stringify([
    'hbs.openai-compatible.credential-key.v1',
    provider,
    input.authenticationMethod,
    endpointFingerprint,
    // URL userinfo is itself authentication material. Keep it only inside the
    // digest input so neither the transcript nor its storage key exposes it.
    endpointUrl.username,
    endpointUrl.password,
    credential,
  ])
  return `sha256:${createHash('sha256').update(canonicalBinding).digest('hex')}`
}

export interface ProviderDispatchCloser {
  readonly dispatchId: string
  readonly sessionId?: string
  seal(): void
  cancel(): void
  close(): void
}

export function debugClaudePersistentManager(event: string, details?: Record<string, unknown>) {
  if (!CLAUDE_PERSISTENT_DEBUG) {
    return
  }
  if (details) {
    console.log('[ProviderManager][ClaudePersistent]', event, details)
  } else {
    console.log('[ProviderManager][ClaudePersistent]', event)
  }
}

export function warnClaudePersistentManager(event: string, details?: Record<string, unknown>) {
  if (details) {
    console.warn('[ProviderManager][ClaudePersistent]', event, details)
  } else {
    console.warn('[ProviderManager][ClaudePersistent]', event)
  }
}

export function providerBridgeVcrRequest(params: ChatParams): Record<string, unknown> {
  const providerPromptPayload = projectProviderPromptPayload(params)
  return {
    messages: params.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.images?.length
        ? {
            images: message.images.map(({ data, sha256, ...image }) => ({
              ...image,
              sha256: sha256
                ?? `sha256:${createHash('sha256').update(data).digest('hex')}`,
            })),
          }
        : {}),
    })),
    rawUserContent: params.rawUserContent,
    ...providerPromptPayload,
    model: params.model,
    cwd: params.cwd,
    allowedTools: params.allowedTools,
    toolSurfaceRoutingTrace: params.toolSurfaceRoutingTrace,
    sessionId: params.sessionId,
    reasoningConfig: params.reasoningConfig,
    externalAgentConfig: params.externalAgentConfig,
    capabilityEntries: params.capabilityEntries?.map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      risk: entry.risk,
      enabled: entry.enabled,
      mounted: entry.mounted,
    })),
    mcpServerAssets: params.mcpServerAssets?.map((asset) => ({
      id: asset.id,
      name: asset.name,
      command: asset.command,
      args: asset.args,
      launch: asset.launch,
    })),
  }
}

export function wrapReservedProviderDispatchStream(
  stream: AsyncGenerator<ChatChunk>,
  lifecycle: Readonly<{
    start(): boolean
    abandonBeforeStart(): void
    cancel(): void
  }>,
): AsyncGenerator<ChatChunk> {
  let started = false
  const wrapped = {
    async next(value?: unknown) {
      if (!started) {
        if (!lifecycle.start()) {
          return { done: true, value: undefined }
        }
        started = true
      }
      return stream.next(value)
    },
    async return(value?: unknown) {
      if (!started) {
        lifecycle.abandonBeforeStart()
        return { done: true, value }
      }
      lifecycle.cancel()
      return stream.return(value)
    },
    async throw(error?: unknown) {
      if (!started) {
        lifecycle.abandonBeforeStart()
        throw error
      }
      lifecycle.cancel()
      return stream.throw(error)
    },
    [Symbol.asyncIterator]() {
      return wrapped
    },
  }
  return wrapped as AsyncGenerator<ChatChunk>
}

export function bindProviderRuntimeCapabilityChunkToHost(
  chunk: ChatChunk,
  capabilityEntries: ChatParams['capabilityEntries'],
  currentSessionId: ChatParams['sessionId'],
  dispatchId: string,
  receipts: RuntimeCapabilityExecutionReceiptRegistry,
): ChatChunk | null {
  if (chunk.type !== 'runtime_capability_execution') {
    return chunk
  }
  try {
    const authenticated = receipts.consume({
      receipt: chunk.hostExecutionReceipt,
      request: chunk.request,
      result: chunk.result,
      dispatchId,
      currentSessionId,
    })
    if (!authenticated) {
      return null
    }
    const bound = bindRuntimeCapabilityExecutionToHost({
      request: authenticated.request,
      result: authenticated.result,
      hostEntries: capabilityEntries,
      currentSessionId,
    })
    if (!bound) {
      return null
    }
    const referenceProjection = projectProviderRuntimeCapabilityReference(chunk)
    if (!referenceProjection.accepted) return null
    const providerToolCallRef = referenceProjection.providerToolCallRef
    return {
      type: 'runtime_capability_execution',
      content: '',
      request: bound.request,
      result: bound.result,
      ...(providerToolCallRef ? { providerToolCallRef } : {}),
    }
  } catch {
    return null
  }
}

export async function* stripHostExecutionReceiptsForVcr(
  source: AsyncIterable<ChatChunk>,
  liveReceipts: Array<string | null>,
  sealOnTerminalChunk: () => void,
): AsyncGenerator<ChatChunk> {
  for await (const chunk of source) {
    if (chunk.type === 'done' || chunk.type === 'error') {
      // Record/verify/update VCR modes collect the complete raw stream before
      // Manager projects any buffered chunk. Seal the Host execution receipt window at
      // the raw terminal boundary, but retain earlier settled receipts until
      // Manager consumes the buffered pre-terminal Runtime facts in order.
      sealOnTerminalChunk()
    }
    if (chunk.type !== 'runtime_capability_execution') {
      yield chunk
      continue
    }
    liveReceipts.push(
      typeof chunk.hostExecutionReceipt === 'string'
        ? chunk.hostExecutionReceipt
        : null,
    )
    const {
      hostExecutionReceipt: _hostExecutionReceipt,
      ...fixtureSafeChunk
    } = chunk
    yield fixtureSafeChunk
  }
}

export function isClaudePersistentProcessEnabled() {
  if (process.env.HBS_DISABLE_CLAUDE_PERSISTENT === '1') {
    debugClaudePersistentManager('persistent disabled via env override')
    return false
  }
  return true
}

export function rejectHostRuntimeCapability(
  reasonCode: string,
  message: string,
  options: {
    disposition?: HostRuntimeCapabilityRejection['disposition']
    retryable?: boolean
    executionStage?: HostRuntimeCapabilityRejection['executionStage']
    validationStage?: HostRuntimeCapabilityRejection['validationStage']
  } = {},
): HostRuntimeCapabilityRejection {
  return Object.freeze({
    kind: 'rejected' as const,
    disposition: options.disposition ?? 'failed',
    reasonCode,
    message,
    retryable: options.retryable ?? false,
    executionStage: options.executionStage ?? 'pre_execution',
    ...(options.validationStage ? { validationStage: options.validationStage } : {}),
  })
}
