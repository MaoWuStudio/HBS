// SPDX-License-Identifier: MPL-2.0
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import type { ConfigurationSidebarTemplateValues } from '../templates/ConfigurationSidebarTemplate'
import { PROTOTYPE_ICONS, PROTOTYPE_SETTINGS_GROUPS, PROTOTYPE_SETTINGS_NAMES } from '../prototypePresentation'

export type PrototypeSettingsSection = keyof typeof PROTOTYPE_SETTINGS_NAMES | `ext:${string}`
export function hasSecretarySettings(extension?: InstalledExtension) {
  return extension?.packageId === 'hbs.secretary' && extension.contributes.settingsPage === 'assistantHubV1'
}
export function settingsSection(value: string | null): PrototypeSettingsSection {
  if (value === 'trash') return 'storage'
  if (value === 'files') return 'workspaces'
  if (value === 'permissions' || value === 'perms') return 'conversation'
  return value && (value in PROTOTYPE_SETTINGS_NAMES || value.startsWith('ext:')) ? value as PrototypeSettingsSection : 'appearance'
}
export function usePrototypeSettingsNavigation(section: PrototypeSettingsSection, select: (section: PrototypeSettingsSection) => void) {
  const uiText = usePrototypeText()
  const { extensions } = useInstalledExtensions()
  const item = (id: PrototypeSettingsSection, name: string) => {
    const icon = id in PROTOTYPE_ICONS ? PROTOTYPE_ICONS[id as keyof typeof PROTOTYPE_ICONS] : PROTOTYPE_ICONS.ext
    return { name, p1: icon[0], p2: icon[1], bg: id === section ? 'var(--selected)' : 'transparent', color: id === section ? 'var(--text-primary)' : 'var(--text-secondary)', weight: id === section ? 500 : 400, iconColor: id === section ? 'var(--text-secondary)' : 'var(--text-tertiary)', click: () => select(id) }
  }
  const configurable = extensions.filter((extension) => extension.enabled && (extension.contributes.settings.length || hasSecretarySettings(extension)))
  const mappedGroups = PROTOTYPE_SETTINGS_GROUPS.map((group) => ({
    id: group.label,
    label: uiText(group.label),
    items: group.ids.map((id) => item(id, uiText(PROTOTYPE_SETTINGS_NAMES[id]))),
  }))
  const extensionGroup = configurable.length
    ? [{ id: '扩展', label: uiText('扩展'), items: configurable.map((extension) => item(`ext:${extension.id}`, extension.name)) }]
    : []
  const beforeExt = mappedGroups.filter((group) => group.id !== '数据' && group.id !== '系统')
  const afterExt = mappedGroups.filter((group) => group.id === '数据' || group.id === '系统')
  return {
    isSettings: true,
    setGroups: [...beforeExt, ...extensionGroup, ...afterExt].map(({ label, items }) => ({ label, items })),
  } satisfies ConfigurationSidebarTemplateValues
}
