// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { JsonObject } from '@hongbaoshu/harness-core'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { getProviderApiKeyEntries, type AppConfig } from '../../config/config-store'
import { isExtensionRecord } from '../../extensions/extension-validation'
import { isLocalModalityEndpoint, selectModalityCredential, type ModalityCredentialRecovery } from '../modality-provider-credentials'
import type { VideoLifecycle } from './video-lifecycle'
import { matchesGenerationService } from '../../providers/local/runtime-options'

export interface VideoRequest {
  channelId: string
  params: JsonObject
  files: Record<string, string>
  config: AppConfig
  fetchImpl: typeof fetch
  signal: AbortSignal
  lifecycle?: VideoLifecycle | undefined
}

export interface VideoResponse {
  response: Response
  /** For encoded workflow audio only. Never use an upstream path as a local filename. */
  audioFormat?: string
  durationSec?: number | undefined
  usage?: { durationMs?: number; totalTokens?: number; completionTokens?: number; credits?: number; creditDetails?: Record<string, number> }
}

type Credential = { credentialId: string; apiKey: string; effectiveBaseUrl?: string | undefined }

// Listing and recovery must not consume a round-robin slot or silently substitute another account.
export function* videoCredentials(config: AppConfig, id: string): Generator<Credential> {
  const provider = Object.hasOwn(config.providers, id) && config.providers[id]
  if (!provider || provider.localRuntimeUnavailable || provider.modelPolicy?.disabled || provider.authType === 'oauth' || provider.protocolAdapterId) return
  const entries = getProviderApiKeyEntries(provider).filter(entry => entry.enabled !== false && entry.apiKey.trim())
  if (!entries.length && !provider.activeApiKeyId && typeof provider.baseUrl === 'string' && isLocalModalityEndpoint(provider.baseUrl)) {
    yield { credentialId: 'loopback', apiKey: '', effectiveBaseUrl: provider.baseUrl }
  }
  if (config.providerApiKeyStoreUnavailable) return
  for (const credential of entries) {
    let effectiveBaseUrl
    try {
      effectiveBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: id, channelBaseUrl: provider.baseUrl, credential, credentialCount: entries.length,
      })
    } catch { continue }
    if (matchesGenerationService(provider, effectiveBaseUrl)) yield { credentialId: credential.id, apiKey: credential.apiKey.trim(), effectiveBaseUrl }
  }
}

export function bindVideoCredential<T extends object>(
  { channelId, config, lifecycle, params }: VideoRequest,
  protocol: string,
  classify: (url: string | undefined) => T | null,
) {
  const providerConfig = Object.hasOwn(config.providers, channelId) && config.providers[channelId]
  const local = providerConfig && typeof params.model === 'string' && providerConfig.localRuntime?.generationModels?.[params.model]?.kind
  const media = protocol === 'audio' || local === 'audio' ? '音频' : protocol === 'hy3d' || local === 'model3d' ? ' 3D ' : '视频'
  const unavailable = media.trimStart() + '生成渠道不可用。'
  if (!providerConfig || providerConfig.modelPolicy?.disabled || providerConfig.authType === 'oauth' || providerConfig.protocolAdapterId
    || (config.providerApiKeyStoreUnavailable && !isLocalModalityEndpoint(providerConfig.baseUrl))) {
    throw new Error(unavailable)
  }
  const identity = (credential: Credential) => createHash('sha256').update(JSON.stringify([
    protocol, channelId, params.model, credential.effectiveBaseUrl, credential.credentialId, credential.apiKey,
  ])).digest('hex')
  if (lifecycle?.resume) {
    for (const key of videoCredentials(config, channelId)) {
      if (identity(key) !== lifecycle.resume.identity) continue
      const endpoint = classify(key.effectiveBaseUrl)
      if (endpoint) return { ...key, endpoint, identity: lifecycle.resume.identity }
    }
    throw new Error('原' + media + '任务的渠道或凭据已变更，请恢复原配置后再查询。')
  }

  const recovery: ModalityCredentialRecovery = {}
  const key = selectModalityCredential({ channelId, providerConfig }, undefined, [], classify, recovery)
  if (!key || config.providerApiKeyStoreUnavailable && key.apiKey) {
    throw Object.assign(new Error(unavailable), recovery)
  }
  return { ...key, identity: identity(key) }
}

export function taskId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w.-]+$/.test(value) || value === '.' || value === '..') {
    throw new Error('视频任务标识无效。')
  }
  return value
}

// Never surface response bodies, credentials or signed links in transport errors.
export async function sendVideoRequest(send: typeof fetch, url: string, init: RequestInit, onHttpError?: (status: number) => void) {
  init.signal?.throwIfAborted()
  let response: Response
  try {
    response = await send(url, { ...init, redirect: 'error', credentials: 'omit' })
  } catch {
    init.signal?.throwIfAborted()
    throw new Error('视频请求未能连接，请检查网络。')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    onHttpError?.(response.status)
    throw new Error('视频渠道返回 HTTP ' + response.status)
  }
  return response
}

export async function readVideoJob(response: Response) {
  const data: unknown = await response.json().catch(() => null)
  if (!isExtensionRecord(data)) throw new Error('视频任务回执无效。')
  return data
}
