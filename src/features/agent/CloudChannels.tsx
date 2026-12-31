// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { X } from 'lucide-react'
import { SUBSCRIPTION_PRESETS, subscriptionPreset, subscriptionRoute } from '@shared/providers/subscriptionPresets'
import { isXaiChannel, xaiChannels } from '@shared/providers/providerOAuth'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { AgentChannelSelection, useAgentChannelCatalog } from './prototypeAgentModels'
import './CloudChannels.css'

export function CloudChannels({ catalog, onAdd, onOpen }: {
  catalog: ReturnType<typeof useAgentChannelCatalog>
  onAdd: () => void
  onOpen: (channel: AgentChannelSelection) => void
}) {
  const text = usePrototypeText()
  const { t } = useI18n()
  const [picking, setPicking] = useState(false)
  const modal = usePrototypeModalFocus(picking)
  const { providers, chatApiIds, isConfigured, providerLabel, modelRows } = catalog
  const apis = chatApiIds.filter(isConfigured)
  const subscriptions = [
    { id: 'openai-codex', name: 'ChatGPT' }, { id: xaiChannels(providers).subscription, name: 'Grok' },
    ...SUBSCRIPTION_PRESETS,
  ]
  const configured = subscriptions.filter(({ id }) => {
    const config = providers[id]
    if (!config) return false
    if (subscriptionPreset(id)) return !!config.apiKeys.length || !!config.apiKeysUnavailable
    return !!config.oauthConfigured || !!config.oauthAccounts?.length || config.oauthConfigured === null
  })
  const available = subscriptions.filter(item => !configured.includes(item))
  const row = (id: string, subscriptionName?: string, choice = false) => {
    const config = providers[id]
    const plan = subscriptionPreset(id)
    const oauth = !!subscriptionName && !plan
    const name = subscriptionName ?? providerLabel(id)
    const connected = oauth ? config?.oauthConfigured : config?.apiKeys?.length
    const unavailable = oauth ? config?.oauthConfigured === null : config?.apiKeysUnavailable
    const keys = text('{{p0}} 个密钥', { p0: String(config?.apiKeys?.length ?? 0) })
    const method = oauth ? text('账号登录') : text('订阅密钥')
    const invalidEndpoint = plan && config && (!subscriptionRoute(id, config.baseUrl) || config.baseUrlUnavailable
      || config.apiKeys.some(key => key.baseUrlUnavailable || !subscriptionRoute(id, key.baseUrl)))
    const info = invalidEndpoint ? text('订阅地址不匹配') : unavailable ? t('apiConfig.credentialStatusUnavailable')
      : config?.modelPolicy?.disabled ? text('已停用') : subscriptionName ? method : connected ? keys : text('未配置')
    const count = subscriptionName
      ? !connected ? '' : oauth ? text('{{count}} 个账号', { count: config?.oauthAccounts?.length ?? 1 }) : keys
      : id === 'doubao_voice' ? text('实时语音通话') : text('{{count}} 个模型', { count: modelRows(id).length })
    const open = () => {
      setPicking(false)
      onOpen({ id, tab: 'credentials', ...(oauth && { oauth: true }), ...(plan && !isConfigured(id) && { fresh: true }) })
    }
    return <button type="button" key={id} className="hbs-cloud__row" aria-haspopup="dialog" onClick={open}>
      <ProviderIcon provider={isXaiChannel(id) ? 'xai' : plan?.vendor ?? id} customIcon={config?.customIcon} variant="color" size={21} />
      <span className="hbs-cloud__label"><span>{name}</span><small>{choice ? method : info}</small></span>
      {!choice && count && <small>{count}</small>}
      <span className="hbs-cloud__action" data-setup={!connected && !unavailable || undefined}>{text(connected || unavailable ? '管理' : '配置')}</span>
    </button>
  }
  return <div className="hbs-cloud">
    <div className="hbs-cloud__columns">
      <section aria-label={text('API 按量付费')}>
        <header><strong>{text('API 按量付费')}</strong>
          <button type="button" aria-haspopup="dialog" onClick={onAdd}>{text('＋ 添加服务商')}</button>
          <p>{text('使用开放平台密钥，按实际用量计费。')}</p>
        </header>
        <div className="hbs-cloud__rows">{apis.length ? apis.map(id => row(id)) : <p>{text('尚未添加服务商')}</p>}</div>
      </section>
      <section aria-label={text('订阅额度')}>
        <header><strong>{text('订阅额度')}</strong>
          {!!available.length && <button type="button" aria-haspopup="dialog" onClick={() => setPicking(true)}>{text('＋ 添加订阅')}</button>}
          <p>{text('使用会员额度，支持账号登录或订阅密钥。')}</p>
        </header>
        <div className="hbs-cloud__rows">{configured.length ? configured.map(({ id, name }) => row(id, name)) : <p>{text('尚未添加订阅')}</p>}</div>
      </section>
    </div>
    {picking && <div className="hbs-cloud__overlay" onClick={event => { if (event.target === event.currentTarget) setPicking(false) }}>
      <div className="hbs-cloud__picker" role="dialog" aria-modal="true" aria-label={text('添加订阅')} tabIndex={-1}
        ref={modal.rootRef} onKeyDown={modal.onKeyDown} onKeyDownCapture={modal.onKeyDownCapture}>
        <header><strong>{text('添加订阅')}</strong>
          <button type="button" ref={modal.closeRef} aria-label={text('关闭')} onClick={() => setPicking(false)}><X size={15} /></button>
        </header>
        <div className="hbs-cloud__rows">{available.map(({ id, name }) => row(id, name, true))}</div>
      </div>
    </div>}
  </div>
}
