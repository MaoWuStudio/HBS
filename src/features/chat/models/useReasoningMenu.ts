// SPDX-License-Identifier: MPL-2.0
import type { ReasoningCapability, ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const TIER_LABELS = { low: '低', mid: '中', high: '高', xhigh: '极高', max: '最大' } as const

/** Shared presentation for the conversation and compaction reasoning controls. */
export function useReasoningMenu(capability: ReasoningCapability) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const label = (tier: ReasoningTier) => tier === 'off'
    ? t(capability.offMode === 'unsupported' ? 'thinking.alwaysOnLabel' : capability.offMode === 'between_tools' ? 'thinking.betweenToolsLabel' : 'thinking.offLabel')
    : capability.supportedTiers.length === 1 && !capability.supportsEffort && !capability.supportsBudgetTokens
      ? t('thinking.onLabel') : uiText(TIER_LABELS[tier])
  return {
    label,
    items: (['off', ...capability.supportedTiers] as const).map(tier => ({
      tier,
      name: label(tier),
      disabled: tier === 'off' && capability.offMode === 'unsupported',
      title: tier === 'off' ? t(capability.offMode === 'unsupported' ? 'thinking.alwaysOnDescription' : capability.offMode === 'between_tools' ? 'thinking.betweenToolsDescription' : 'thinking.offDescription') : undefined,
    })),
  }
}
