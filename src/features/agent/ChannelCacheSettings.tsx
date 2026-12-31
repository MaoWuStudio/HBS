// SPDX-License-Identifier: MPL-2.0
import { useI18n } from '@/i18n/I18nProvider'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { PromptCacheField } from '@/features/configuration/PromptCacheField'
import type { useProviderChannelManager } from './useProviderChannelManager'

type ChannelState = ReturnType<typeof useProviderChannelManager>

export function ChannelCacheSettings({ state }: { state: ChannelState }) {
  const { t } = useI18n()
  const { draft, patch, provider, cacheControls } = state
  const label = t('prototype.channel.promptCacheTtl')
  if (!cacheControls.length) return null
  const mixedOpenAI = cacheControls.some(item => item.route.field === 'openaiPromptCacheTtl')
    && cacheControls.some(item => item.route.field === 'openaiChatPromptCacheTtl')
  return <div className="hbs-cache-protocols" role="group" aria-label={label}
    data-extended-labels={mixedOpenAI || provider === 'google' || provider === 'moonshotai' || provider === 'volcengine' || provider === 'qwen' || undefined}>
    {cacheControls.map(({ route, model, mixedProtocol }) => {
      const { field, protocol } = route
      if (field === 'geminiCacheWritesEnabled') {
        const hint = t('prototype.channel.geminiCacheWritesHint')
        const name = t('prototype.channel.geminiCacheWrites')
        return <div key={field} className="hbs-channel__field">
          <span className="hbs-cache-field-label">{name}
            <FieldInfo label={t('prototype.channel.cacheRateInfo')} hint={hint} />
          </span>
          <button type="button" role="switch" aria-label={name} aria-description={hint}
            className="hbs-channel__switch" aria-checked={draft.geminiCacheWritesEnabled}
            onClick={() => patch({ geminiCacheWritesEnabled: !draft.geminiCacheWritesEnabled })} />
        </div>
      }
      let name = label
      if (field === 'openaiPromptCacheRetention' || field === 'metaPromptCacheRetention') name = t('prototype.channel.cacheRetention')
      else if (field === 'qwenPromptCacheTtl') name = t('prototype.channel.qwenCache')
      else if (field === 'qwenKimiPromptCacheTtl') name = t('prototype.channel.bailianKimi')
      else if (provider === 'google-vertex') name = t('prototype.channel.cacheClaudeVertex')
      else if (provider === 'moonshotai' || provider === 'volcengine' || mixedOpenAI) name += ' · ' + (protocol === 'openai-responses'
        ? 'Responses' : protocol === 'anthropic-messages' ? 'Messages' : 'Chat')
      return <PromptCacheField key={field} provider={provider} model={model} channelLabel={name}
        hostedKimi={field === 'qwenKimiPromptCacheTtl'}
        view={{ ...route, protocol: mixedProtocol ? undefined : protocol }} value={route.channelDefault}
        onChange={choice => { if (choice && route.choices.some(v => v === choice)) patch({ [field]: choice }) }} />
    })}
  </div>
}
