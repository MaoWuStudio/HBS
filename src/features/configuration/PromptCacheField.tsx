// SPDX-License-Identifier: MPL-2.0
import { useId } from 'react'
import type { SessionCacheChoice, SessionCacheView } from '@shared/chat/sessionPromptCache'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useI18n } from '@/i18n/I18nProvider'
import { promptCacheLabel } from './promptCacheLabel'
import './PromptCacheField.css'

type Translator = ReturnType<typeof useI18n>['t']
type CacheControl = Pick<SessionCacheView, 'choices' | 'channelDefault' | 'protocol'>
interface CacheFieldProps {
  view: CacheControl
  model?: string
  provider: string
  value: SessionCacheChoice | null
  disabled?: boolean
  onChange: (value: SessionCacheChoice | null) => void
  channelLabel?: string
  hostedKimi?: boolean
}

function rateHint(t: Translator, provider: string, model: string | undefined, protocol: string | undefined, choice: SessionCacheChoice, hostedKimi: boolean) {
  const read = (rate: string) => t('prototype.channel.cacheReadRate', { rate })
  let text: string
  if (provider === 'meta_muse') {
    text = t('prototype.channel.metaRetentionHint')
  } else if (provider === 'openai') {
    if (choice === 'default' || choice === 'in_memory' || choice === '24h') text = t('prototype.channel.cacheRetentionHint')
    else if (choice === 'off') text = t('prototype.channel.cacheOff')
    else {
      const write = t(choice === '12h_prefix' ? 'prototype.channel.cacheMixed' : choice === '12h'
        ? 'prototype.channel.cacheLong' : 'prototype.channel.promptCacheTtlHint')
      const rate = model && /^gpt-(?:6\.3-astra|6\.2-(?:astra|sol)|6\.1-(?:sol|terra))$/u.test(model) ? read('0.05×') : ''
      text = [write, rate, choice !== '30m' && t('prototype.channel.cacheUpgrade')].filter(Boolean).join(' ')
    }
  } else if (provider === 'google-vertex') {
    text = t(choice === 'off' ? 'prototype.channel.cacheNoMarkers' : 'prototype.channel.cacheVertexHint')
  } else if (provider === 'moonshotai' || provider === 'volcengine') {
    text = t(model === 'kimi-k3.1-pro' ? 'prototype.channel.kimiProHint' : 'prototype.channel.kimiPromptCacheTtlHint')
  } else if (provider === 'qwen') {
    text = t(hostedKimi ? 'prototype.channel.bailianKimiHint' : 'prototype.channel.qwenCacheHint')
  } else if (provider === 'google') {
    text = t('prototype.channel.geminiCacheWritesHint')
  } else {
    const rate = model?.match(/^claude-(opus|sonnet)-5-[56](?:-|$)/u) ? read('0.05×')
      : model?.match(/^claude-(?:haiku|sonnet|opus)-4(?:-|$)/u) ? read('0.1×') : ''
    text = choice === 'off' ? t('prototype.channel.cacheNoMarkers')
      : [t('prototype.channel.anthropicPromptCacheTtlHint'), rate].filter(Boolean).join(' ')
  }
  const wire = protocol === 'openai-responses' ? 'Responses'
    : protocol === 'openai-chat-completions' ? 'Chat Completions'
      : protocol === 'anthropic-messages' ? 'Messages' : ''
  return [wire, text].filter(Boolean).join(' · ')
}

/** The host supplies allowed choices. Only a session can inherit the channel value. */
export function PromptCacheField({ view, provider, model, value, disabled, onChange, channelLabel, hostedKimi }: CacheFieldProps) {
  const { t } = useI18n()
  const id = useId()
  const hint = rateHint(t, provider, model, view.protocol, value ?? view.channelDefault,
    hostedKimi ?? (model === 'kimi-k3' || model === 'kimi-k3.1-pro'))
  const session = channelLabel === undefined
  const label = channelLabel ?? t(view.choices.some(v => v === '24h') ? 'prototype.channel.cacheRetention' : 'prototype.channel.promptCacheTtl')
  const format = (v: SessionCacheChoice) => {
    if (provider === 'qwen') return t(v === 'default' ? 'prototype.channel.qwenCacheDefault'
      : v === '1h' ? 'prototype.channel.qwenCache1h' : 'prototype.channel.qwenCache5m')
    if (v === 'off' && provider !== 'openai') return t('prototype.channel.cacheClaudeOff')
    return t(promptCacheLabel(v))
  }
  const choices = view.choices
  return <div className={session ? 'hbs-cache-session-field' : 'hbs-channel__field hbs-cache-channel-field'}>
    <span className="hbs-cache-field-label">
      <label htmlFor={id}>{label}</label>
      <FieldInfo label={t('prototype.channel.cacheRateInfo')} hint={hint} />
      {session && <span>{t('prototype.channel.cacheOnlyHere')}</span>}
    </span>
    <ThemedSelect id={id} aria-label={session ? t('prototype.channel.sessionCache') : label}
      aria-description={hint} disabled={disabled} value={value ?? ''} onChange={event => {
        const raw = event.target.value
        if (session && !raw) { onChange(null); return }
        const next = choices.find(choice => choice === raw)
        if (next !== undefined) onChange(next)
      }}>
      {session && <option value="">{t('prototype.channel.followCache', { value: format(view.channelDefault) })}</option>}
      {choices.map(choice => <option value={choice} key={choice}>{format(choice)}</option>)}
    </ThemedSelect>
  </div>
}
