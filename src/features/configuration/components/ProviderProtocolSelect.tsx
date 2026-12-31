// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { FieldInfo } from '@/components/ui/FieldInfo'
import {
  allowedChannelProtocolPreferences,
  isOpenAIProtocolPreference,
  resolveAutoChannelProtocolMode,
  supportsGoogleProtocolSelection,
  type OpenAIProtocolPreference,
} from '@shared/providers/openaiProtocol'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export function GoogleProtocolInfo() {
  const { t } = useI18n()
  const text = usePrototypeText()
  return <FieldInfo label={t('prototype.channel.protocolInfoLabel')}
    hint={text('官方 Gemini 对话默认优先使用 Interactions。手选 Interactions 后，服务拒绝时会直接报错。非流式、禁用存储、单区域或不支持续接的请求仍使用 GenerateContent。')} />
}

export function ProviderProtocolSelect({ id, provider, baseUrl, value, disabled, onChange }: {
  id?: string
  provider: string
  baseUrl?: string
  value: OpenAIProtocolPreference
  disabled?: boolean
  onChange: (value: OpenAIProtocolPreference) => void
}) {
  const { t } = useI18n()
  const google = supportsGoogleProtocolSelection(provider)
  const autoMode = resolveAutoChannelProtocolMode(provider, baseUrl)
  const resolvedAutoProtocol = provider === 'minimax_m_plan' ? 'Anthropic Messages' : autoMode === 'responses'
    ? 'OpenAI Responses'
    : autoMode === 'by_model'
      ? t('prototype.channel.protocolByModel')
      : 'Chat Completions'
  const labels: Record<OpenAIProtocolPreference, string> = {
    auto: google ? t('prototype.channel.protocolAuto') : t('prototype.channel.protocolAutoResolved', { protocol: resolvedAutoProtocol }),
    by_model: t('prototype.channel.protocolByModel'),
    chat_completions: 'OpenAI Chat Completions',
    responses: 'OpenAI Responses',
    anthropic_messages: 'Anthropic Messages',
    google_interactions: 'Interactions',
    google_generate_content: google ? 'GenerateContent' : t('prototype.channel.protocolGoogleGenerateContent'),
  }
  return <ThemedSelect id={id} aria-label={t('prototype.channel.protocol')} disabled={disabled} value={value} onChange={event => {
    if (isOpenAIProtocolPreference(event.target.value)) onChange(event.target.value)
  }}>
    {allowedChannelProtocolPreferences(provider).map(key => <option key={key} value={key}>{labels[key]}</option>)}
  </ThemedSelect>
}
