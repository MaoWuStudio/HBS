// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { allowedProtocolAdapterBaseProtocols } from '@shared/providers/openaiProtocol'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useI18n } from '@/i18n/I18nProvider'
import { useThemeOptional } from '@/theme/ThemeProvider'

export function ProviderProtocolAdapterField({ provider, oauth, value, onChange }: {
  provider: string; oauth: boolean; value: string | null; onChange(value: string): void
}) {
  const { t, locale } = useI18n()
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const allowedProtocols = !oauth ? allowedProtocolAdapterBaseProtocols(provider) : []
  const supported = allowedProtocols.length > 0
  if (!supported && value === '') return null
  const adapters = supported && !safeMode ? extensions.filter(extension => extension.enabled).flatMap(extension =>
    (extension.contributes.providerAdapters ?? [])
      .filter(adapter => allowedProtocols.includes(adapter.baseProtocol))
      .map(adapter => ({
        id: `${extension.packageId}:${adapter.id}`,
        label: `${adapter.label} · ${extension.name}`,
        catalog: adapter.catalog,
      }))) : []
  if (value === '' && !adapters.length) return null
  const catalog = adapters.find(item => item.id === value)?.catalog
  return <><label className="hbs-channel__field">
    <span>{t('prototype.channel.protocolAdapter')}</span>
    <ThemedSelect value={value ?? 'invalid'} onChange={event => onChange(event.target.value)}>
      <option value="">{t('prototype.channel.standardProtocol')}</option>
      {value === null && <option value="invalid" disabled>{t('prototype.channel.invalidProtocolAdapter')}</option>}
      {value && !adapters.some(adapter => adapter.id === value) && <option value={value} disabled>{t('prototype.channel.unavailableProtocolAdapter', { id: value })}</option>}
      {adapters.map(adapter => <option key={adapter.id} value={adapter.id}>{adapter.label}</option>)}
    </ThemedSelect>
  </label>
  {catalog && <small className="hbs-channel__caption">
    {locale.startsWith('zh') ? '目录请求' : 'Directory request'} · GET <bdi>{catalog.path}</bdi>
    {catalog.examples?.length ? locale.startsWith('zh') ? ' · 离线映射示例已通过' : ' · Offline mapping examples passed' : ''}
    {locale.startsWith('zh') ? '。刷新和连接测试会访问所选渠道。模型验证可能计费。' :
      '. Refresh and connection tests contact this channel. Inference checks may incur charges.'}
  </small>}</>
}
