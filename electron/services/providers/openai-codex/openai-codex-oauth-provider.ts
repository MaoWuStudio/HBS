// SPDX-License-Identifier: MPL-2.0
import type { HarnessModel } from '@hongbaoshu/harness-core'
import type { AIProvider, ChatParams, ChatChunk, ProviderConfig } from '../../ai/types'
import { resolveProviderOAuthCredentials } from '../auth/provider-oauth-service'
import type { ProviderOAuthCredentials } from '../auth/provider-oauth'
import {
  isIssuedApprovalReviewerProviderTransportPolicy,
  type ApprovalReviewerProviderTransportPolicy,
} from '../protocol/approval-reviewer-provider-transport-policy'
import { resolveSessionCacheAffinityId } from '../../harness/agents/agent-task-session'
import type { OpenAIResponsesPrewarmRequest } from '../openai-responses/responses-websocket'
import { createOpenAICodexHarnessModel } from './openai-codex-harness-model'
import { createOpenAICodexReviewerHarnessModel } from './openai-codex-reviewer-harness-model'

export interface OpenAICodexOAuthProviderOptions {
  /** Main-issued only for the disposable independent Reviewer runtime. */
  readonly approvalReviewerProviderTransportPolicy?: ApprovalReviewerProviderTransportPolicy
}

export class OpenAICodexOAuthProvider implements AIProvider {
  readonly name = 'openai-codex-oauth'
  readonly contextHistoryOwnership = 'host_full' as const
  readonly harnessModel: HarnessModel
  private config: ProviderConfig
  private readonly admittedCredentialId: string | null
  private readonly abortControllers = new Map<string, Set<AbortController>>()
  private readonly closeModel?: () => void
  private readonly prepareModelTransport?: (sessionId: string, model: string, signal?: AbortSignal, turnId?: string) => void
  private readonly prewarmModelTransport?: (sessionId: string, request: OpenAIResponsesPrewarmRequest, signal?: AbortSignal) => Promise<void>
  private destroyed = false

  constructor(
    config: ProviderConfig,
    options: Readonly<OpenAICodexOAuthProviderOptions> = {},
  ) {
    this.config = { ...config }
    const configuredCredentialId = config.oauthCredentials?.credentialId?.trim() || null
    this.admittedCredentialId = configuredCredentialId
      && config.credentialIdentity === `oauth:${configuredCredentialId}`
      && (!config.authToken || config.authToken === config.oauthCredentials?.access)
      ? configuredCredentialId
      : null
    const registerAbortController = (sessionId: string, controller: AbortController) => (
      this.registerAbortController(sessionId, controller)
    )
    if (isIssuedApprovalReviewerProviderTransportPolicy(options.approvalReviewerProviderTransportPolicy)) {
      this.harnessModel = createOpenAICodexReviewerHarnessModel({ config, registerAbortController })
    } else {
      const model = createOpenAICodexHarnessModel({
        getConfig: () => this.config,
        resolveCredentials: (refresh) => this.resolveCredentials(refresh),
        registerAbortController,
        resolveSessionAffinitySessionId: resolveSessionCacheAffinityId,
      })
      this.harnessModel = model
      this.closeModel = model.close
      this.prepareModelTransport = model.prepareSessionTransport
      this.prewarmModelTransport = model.prewarmSessionTransport
    }
  }

  prepareSessionTransport(sessionId: string, model: string, signal?: AbortSignal, turnId?: string): void {
    if (this.destroyed) return
    this.prepareModelTransport?.(sessionId, model, signal, turnId)
  }

  prewarmSessionTransport(
    sessionId: string,
    request: OpenAIResponsesPrewarmRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.destroyed || !this.prewarmModelTransport) return Promise.resolve()
    return this.prewarmModelTransport(sessionId, request, signal)
  }

  updateConfig(config: Partial<ProviderConfig>) {
    if (this.destroyed) return
    Object.assign(this.config, config)
  }

  async *sendMessage(_params: ChatParams): AsyncGenerator<ChatChunk> {
    if (this.destroyed) {
      yield { type: 'error', content: 'OpenAI Codex OAuth provider is no longer available.' }
      return
    }
    yield {
      type: 'error',
      code: 'legacy_provider_dispatch_unavailable',
      content: 'OpenAI Codex ordinary chat is available only through Harness Core.',
    }
  }

  stop(sessionId?: string) {
    if (sessionId) {
      for (const controller of this.abortControllers.get(sessionId) ?? []) controller.abort()
      return
    }
    for (const controllers of this.abortControllers.values()) {
      for (const controller of controllers) controller.abort()
    }
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.stop()
    this.abortControllers.clear()
    this.closeModel?.()
  }

  private async resolveCredentials(refresh?: { forceRefresh: true; expectedAccess: string }): Promise<ProviderOAuthCredentials | null> {
    if (this.destroyed) return null
    const admittedCredentialId = this.admittedCredentialId
    if (!admittedCredentialId) return null
    const credentials = await resolveProviderOAuthCredentials('openai-codex', {
      credentialId: admittedCredentialId,
      expectedAccess: this.config.oauthCredentials?.access || this.config.authToken,
      ...refresh,
      onUpdated: (refreshed) => {
        if (this.destroyed || refreshed.credentialId !== admittedCredentialId) return
        this.config.oauthCredentials = refreshed
        this.config.authToken = refreshed.access
        this.config.onOauthCredentialsUpdated?.(refreshed)
      },
    })
    if (
      this.destroyed
      || !credentials
      || credentials.provider !== 'openai-codex'
      || credentials.credentialId !== admittedCredentialId
      || this.config.credentialIdentity !== `oauth:${admittedCredentialId}`
    ) return null
    return credentials
  }

  private registerAbortController(
    sessionId: string | undefined,
    controller: AbortController,
  ): () => void {
    const ownerSessionId = sessionId?.trim() || '__openai_codex_global__'
    const controllers = this.abortControllers.get(ownerSessionId) ?? new Set<AbortController>()
    controllers.add(controller)
    this.abortControllers.set(ownerSessionId, controllers)
    return () => {
      controllers.delete(controller)
      if (controllers.size === 0) this.abortControllers.delete(ownerSessionId)
    }
  }
}
