// SPDX-License-Identifier: MPL-2.0
import type { TranslationKey } from '@shared/i18n/core'
import { parseRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { TurnErrorSummary } from '@/features/chat/activity/chatRenderParts'

const limitCorrections = new Map<string, readonly [string, TranslationKey]>([
  ['provider_rpm_http_429', ['每分钟请求数（RPM）已达上限', 'prototype.chat.providerRpmLimit']],
  ['provider_tpm_http_429', ['每分钟 Token 数（TPM）已达上限', 'prototype.chat.providerTpmLimit']],
  ['provider_throughput_http_429', ['账号吞吐量已达上限（RPM / TPM）', 'prototype.chat.providerThroughputLimit']],
  ['provider_concurrency_http_429', ['模型并发请求已达上限', 'prototype.chat.providerConcurrencyLimit']],
  ['provider_burst_http_429', ['请求量增长过快', 'prototype.chat.providerBurstLimit']],
  ['provider_tpd_http_429', ['每日 Token 额度已用完', 'prototype.chat.providerDailyTokenLimit']],
  ['provider_account_limit_http_429', ['账号配额不足', 'prototype.chat.providerAccountLimit']],
  ['provider_usage_paused_http_429', ['达到用量上限，服务已暂停', 'prototype.chat.providerUsagePaused']],
])

export function providerCorrection(error: Pick<TurnErrorSummary, 'code' | 'recoveryPolicy'>) {
  const policy = parseRuntimeRecoveryPolicy(error.recoveryPolicy)
  const kind = policy?.scope === 'model' ? policy.kind : undefined
  const status = error.code.match(/_http_(401|403|404|429)$/u)?.[1]
  const provider = typeof policy?.details?.provider === 'string' ? policy.details.provider : undefined
  const quota = { provider, tab: 'quota', label: '查看额度' } as const
  const limit = limitCorrections.get(error.code)
  if (limit) return { heading: limit[0], hint: limit[1], settings: quota }
  if (kind === 'provider_auth_required' || status === '401') {
    return { heading: '渠道身份验证失败', hint: 'prototype.chat.providerAuthCorrection', settings: { provider, tab: 'credentials', label: '检查凭据' } } as const
  }
  if (kind === 'provider_quota_exceeded') {
    return { heading: '渠道额度不足', hint: 'prototype.chat.providerQuotaCorrection', settings: quota } as const
  }
  if (kind === 'model_unavailable' || status === '403' || status === '404') {
    return { heading: '当前模型不可用', hint: 'prototype.chat.providerModelCorrection', settings: { provider, tab: 'credentials', label: '检查渠道' } } as const
  }
  if (kind === 'provider_rate_limited' || status === '429') {
    return { heading: '渠道暂时限流', hint: 'prototype.chat.providerLimitCorrection', settings: quota } as const
  }
  return null
}
