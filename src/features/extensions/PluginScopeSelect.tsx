// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useI18n } from '@/i18n/I18nProvider'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import { discoverySurface } from '@shared/extensions/pluginDiscovery'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { PluginInstallScope } from '@shared/extensions/pluginInstallScope'

export function useDiscoveryText() {
  const { t, runtimeLocale, locale } = useI18n()
  return (zh: string, en: string) => translateDeferredSourceText(runtimeLocale ?? locale, zh, en, t)
}
export function chatSurfaces(extensions: readonly InstalledExtension[]) {
  return extensions.filter(item => item.enabled).flatMap(item => [
    ...item.contributes.apps.filter(app => app.hostSurface === 'chat').map(app => ({
      id: discoverySurface({ extensionId: item.id, appId: app.id }), name: item.name + ' · ' + app.title,
    })),
    ...item.contributes.workspaceSlots?.map(slot => ({
      id: discoverySurface({ extensionId: item.id, slotId: slot.id }), name: item.name + ' · ' + slot.name,
    })) ?? [],
  ])
}

export function PluginScopeSelect({ scope, sessionId, extensions = [], onChange, disabled }: {
  scope: PluginInstallScope
  sessionId?: string | null
  extensions?: readonly InstalledExtension[]
  onChange: (next: PluginInstallScope) => void
  disabled?: boolean
}) {
  const t = useDiscoveryText()
  const [profiles, setProfiles] = useState<readonly { id: string; name: string }[]>([])
  useEffect(() => {
    let active = true
    void window.workbench?.loadAgentProfiles?.().then(items => {
      if (active) setProfiles(items.map(({ id, name }) => ({ id, name })))
    }).catch(() => undefined)
    return () => { active = false }
  }, [])
  const options: { key: string; value: PluginInstallScope; label: string }[] = [
    { key: 'install', value: { kind: 'install' }, label: t('仅安装', 'Install only') },
    ...(sessionId ? [{ key: 'session', value: { kind: 'session' as const }, label: t('当前会话', 'This conversation') }] : []),
    { key: 'provider', value: { kind: 'provider' }, label: t('仅注册提供方', 'Register provider only') },
    ...[{ id: 'chat', name: t('主对话', 'Chat') }, ...chatSurfaces(extensions)].map(item => ({
      key: 'surface:' + item.id, value: { kind: 'surface' as const, surfaceId: item.id }, label: t('工作面', 'Surface') + ' · ' + item.name,
    })),
    ...profiles.map(item => ({ key: 'profile:' + item.id, value: { kind: 'profile' as const, profileId: item.id },
      label: t('人格', 'Persona') + ' · ' + item.name })),
    { key: 'global', value: { kind: 'global' }, label: t('全局默认人格', 'Global default persona') },
  ]
  const key = scope.kind === 'surface' ? 'surface:' + scope.surfaceId : scope.kind === 'profile' ? 'profile:' + scope.profileId : scope.kind
  return <ThemedSelect aria-label={t('安装范围', 'Install scope')} value={key} disabled={disabled}
    style={{ minWidth: 0, maxWidth: 'min(36vw, 184px)', fontSize: 12, minHeight: 28 }}
    onChange={event => {
      const target = options.find(item => item.key === event.target.value)
      if (target) onChange(target.value)
    }}>
    {!options.some(item => item.key === key) && <option value={key} disabled>{t('目标不可用', 'Unavailable target')}</option>}
    {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
  </ThemedSelect>
}
