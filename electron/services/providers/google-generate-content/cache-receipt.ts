// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelRequest, HarnessModelUsage } from '@hongbaoshu/harness-core'
import { supportsGeminiWriteControl } from '@shared/providers/capabilities/google'
import { isOfficialGoogleGenerateContentBaseUrl } from '@shared/providers/providerDefaults'
import type { ProviderConfig } from '../../ai/types'
import { diagnosticKey, type DiagnosticInput } from '../../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../../harness/runtime-events/diagnostic-journal'

// Developer API only. The published effective date has no cutover time, so
// report the UTC calendar schedule for diagnostics, never a billing adjustment.
// https://aistudio.google.com/docs/caching#gemini-4-caching-pricing-changes
export function recordGeminiCacheReceipt(
  request: Pick<HarnessModelRequest, 'sessionId' | 'turnId' | 'requestId'>,
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl' | 'protocolAdapterId' | 'oauthCredentials'>>,
  model: string,
  receipt: {
    protocol: 'google-interactions' | 'google-generate-content'
    startedAt: number
    mode: 'full' | 'delta'
    writesDisabled: boolean
    usage: HarnessModelUsage
    final: boolean
    failed?: boolean
  },
  record: (event: DiagnosticInput) => void = recordDiagnostic,
) {
  if (config.provider.trim().toLowerCase() !== 'google' || config.protocolAdapterId || config.oauthCredentials
    || !isOfficialGoogleGenerateContentBaseUrl(config.baseUrl) || !supportsGeminiWriteControl(model)) return
  try {
    const { usage, startedAt, writesDisabled } = receipt
    const paid = startedAt >= Date.UTC(2027, 0, 12)
    // total_cached_tokens and cachedContentTokenCount are reads. No public
    // Google usage schema currently splits new writes out of uncached input.
    const measured = usage.cacheMeasuredInputTokens ?? usage.inputTokens
    const read = usage.cachedInputTokens
    const written = usage.cacheWriteInputTokens
    const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0
    const hasRead = valid(read) && (!valid(measured) || read <= measured)
    const hasWrite = valid(written) && (!valid(usage.inputTokens)
      || written <= usage.inputTokens - (hasRead ? read : 0))
    record({
      kind: 'response_receipt', protocol: receipt.protocol, modelFamily: 'gemini', transport: 'http',
      session: diagnosticKey(request.sessionId), turn: diagnosticKey(request.sessionId, request.turnId),
      ...(request.requestId && { request: diagnosticKey(request.sessionId, request.requestId) }),
      responseMode: receipt.mode, responseStatus: receipt.failed ? 'failed' : receipt.final ? 'completed' : 'incomplete',
      receiptInput: usage.inputTokens, receiptOutput: usage.outputTokens,
      cacheRead: hasRead ? read : undefined, cacheInput: hasRead ? measured : undefined,
      cacheWrite: hasWrite ? written : undefined,
      cacheWriteEvidence: hasWrite ? 'reported' : written === undefined ? 'missing' : 'invalid',
      geminiWriteMode: writesDisabled ? 'off' : 'auto',
      geminiWriteRate: paid ? (writesDisabled ? 'disabled' : '1.25x') : 'base',
    })
  } catch { /* Local diagnostics must not interrupt sampling. */ }
}
