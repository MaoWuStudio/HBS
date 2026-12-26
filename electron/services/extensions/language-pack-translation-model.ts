// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { normalizeAgentProfiles, resolveDefaultAgentProfile } from '@shared/agents/agentProfiles'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { loadConfig, type AppConfig } from '../config/config-store'
import type { LanguagePackBatchTranslateInput, LanguagePackBatchTranslator } from './plugin-language-pack-generator'
import { hydrateSessionExecutionRoute } from '../harness/model-adapters/chat-route-and-provider-state'
import { getSessionMetadata } from '../persistence/database/app-database'
import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { handleSelectionAiComplete } from '../chat/selection-ai/selection-ai-completion'

function readConfiguredProviderDefaultModel(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return ''
  const record = entry as { selectedModel?: unknown; defaultModel?: unknown }
  if (typeof record.selectedModel === 'string' && record.selectedModel.trim()) return record.selectedModel.trim()
  if (typeof record.defaultModel === 'string' && record.defaultModel.trim()) return record.defaultModel.trim()
  return ''
}

function resolveUsableRoute(
  config: AppConfig,
  candidate: { backendType?: string | null; apiProvider?: string; model?: string },
): { provider: string; model: string; endpoint?: string } | null {
  const route = resolveExecutionRoute({
    backendType: candidate.backendType ?? 'native_agent',
    apiProvider: candidate.apiProvider,
    ...(candidate.model ? { model: candidate.model } : {}),
  })
  if (!route || route.kind !== 'direct_model') return null
  const requestedModel =
    candidate.model?.trim()
    || readConfiguredProviderDefaultModel(config.providers?.[route.providerId])
    || route.modelId
    || ''
  const providerConfig = resolveApiProviderConfig(route.providerId, requestedModel || undefined, config)
  if (!providerConfig) return null
  const finalModel = providerConfig.model?.trim() || requestedModel
  if (!finalModel) return null
  return { provider: route.providerId, model: finalModel, endpoint: providerConfig.baseUrl }
}

function resolveLanguagePackModelRoute(
  config: AppConfig,
  sessionId?: string | null,
): { provider: string; model: string; endpoint?: string } {
  const candidateSessionIds = [sessionId, config.lastSessionId].filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  )
  for (const id of new Set(candidateSessionIds)) {
    try {
      const metadata = getSessionMetadata(id)
      if (!metadata) continue
      const hydrated = hydrateSessionExecutionRoute({}, metadata)
      const matched = resolveUsableRoute(config, hydrated)
      if (matched) return matched
    } catch {
      // Ignore unreadable session metadata and continue fallback chain.
    }
  }

  const persona = resolveDefaultAgentProfile(normalizeAgentProfiles(config.agentProfiles))
  if (persona?.apiProvider) {
    const personaModel = readConfiguredProviderDefaultModel(config.providers?.[persona.apiProvider]) || persona.model
    const safeModel =
      personaModel === 'sonnet' && !readConfiguredProviderDefaultModel(config.providers?.[persona.apiProvider])
        ? ''
        : personaModel
    const matched = resolveUsableRoute(config, {
      backendType: persona.backendType ?? 'native_agent',
      apiProvider: persona.apiProvider,
      model: safeModel,
    })
    if (matched) return matched
  }

  for (const [providerId, entry] of Object.entries(config.providers ?? {})) {
    const matched = resolveUsableRoute(config, {
      backendType: 'native_agent',
      apiProvider: providerId,
      model: readConfiguredProviderDefaultModel(entry),
    })
    if (matched) return matched
  }

  throw new Error('尚未找到可用于生成语言包的模型渠道，请先在「智能体 → 模型与渠道」配置可用服务商。')
}

function parseBatchResponseObject(rawText: string): Readonly<Record<string, string>> {
  const trimmed = rawText.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
  const candidates = [trimmed]
  const objStart = trimmed.indexOf('{')
  const objEnd = trimmed.lastIndexOf('}')
  if (objStart >= 0 && objEnd > objStart) {
    const slice = trimmed.slice(objStart, objEnd + 1)
    if (slice !== trimmed) candidates.push(slice)
  }
  const arrStart = trimmed.indexOf('[')
  const arrEnd = trimmed.lastIndexOf(']')
  if (arrStart >= 0 && arrEnd > arrStart) {
    const slice = trimmed.slice(arrStart, arrEnd + 1)
    if (slice !== trimmed) candidates.push(slice)
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') out[k] = v
        }
        if (Object.keys(out).length > 0) return out
      }
      if (Array.isArray(parsed)) {
        const out: Record<string, string> = {}
        for (const row of parsed) {
          if (
            row
            && typeof row === 'object'
            && typeof (row as { id?: unknown }).id === 'string'
            && typeof (row as { text?: unknown }).text === 'string'
          ) {
            out[(row as { id: string }).id] = (row as { text: string }).text
          }
        }
        if (Object.keys(out).length > 0) return out
      }
    } catch {
      // Try next slice candidate.
    }
  }
  throw new Error('语言包翻译批次未返回有效的 JSON 映射对象。')
}

export function createHostLanguagePackBatchTranslator(
  sessionId?: string | null,
): LanguagePackBatchTranslator {
  const config = loadConfig()
  const { provider, model, endpoint } = resolveLanguagePackModelRoute(config, sessionId)
  const reasoning = resolveReasoningCapability({ backendType: 'native_agent', apiProvider: provider, model, endpoint })
  const thinkingTier = reasoning.offMode === 'unsupported' ? reasoning.supportedTiers[0] : 'off'

  return async (input: LanguagePackBatchTranslateInput) => {
    const result = await handleSelectionAiComplete(
      {
        requestId: `language-pack:${input.locale}:${input.batchIndex}:${randomUUID()}`,
        backendType: 'native_agent',
        apiProvider: provider,
        model,
        thinkingTier,
        systemPrompt: [
          `You are a native software UI localization specialist generating a complete HBS AI Workbench language pack for "${input.label}" (${input.locale}).`,
          'Each input item gives both English ("en") and Simplified Chinese ("zh") UI strings for full semantic disambiguation.',
          'Rules:',
          '1. Preserve every {{placeholder}} token character-for-character (including braces and inner variable names).',
          '2. Preserve product and technical identifiers such as HongBaoShu, HBS, MCP, Sandbox, Git, Worktree, Provider, Markdown, PDF, Ctrl, Alt, Esc.',
          '3. Keep concise button/menu/badge length appropriate for desktop software UI; preserve any leading or trailing spaces.',
          input.instructions ? `4. Style / terminology instructions: ${input.instructions}` : '',
          'Return ONLY a valid JSON object mapping each unit "id" to its translated string, e.g. {"u0000": "...", "u0001": "..."}. Do not wrap in markdown code fences.',
        ]
          .filter(Boolean)
          .join('\n'),
        userPrompt: JSON.stringify(
          input.units.map((u) => ({ id: u.id, en: u.en, zh: u.zh })),
        ),
      },
      undefined,
      'transient',
      { signal: input.signal },
    )
    input.signal.throwIfAborted()
    if (!result.ok || !result.completed) {
      throw new Error(result.errorMessage || `语言包批次 ${input.batchIndex + 1}/${input.totalBatches} 未完成。`)
    }
    return parseBatchResponseObject(result.assistantResponseText ?? '')
  }
}
