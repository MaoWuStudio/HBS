// SPDX-License-Identifier: MPL-2.0
import { BUILTIN_SETTINGS, type BuiltinSettingDefinition } from '@shared/settings/settingsRegistry'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { formatHongbaoshuShellAddress as formatHongbaoshuAddress } from '@shared/links/codec'

export interface SettingSearchEntry {
  id: string
  section: string
  label: string
  keywords: string
  address: string
}

/** Only definition metadata is searchable; saved setting values and user profile text never enter the index. */
export function buildSettingSearchEntries(
  translate: (text: string) => string,
  extensions: readonly InstalledExtension[],
): SettingSearchEntry[] {
  const entries = Object.entries(BUILTIN_SETTINGS)
    .filter(([, raw]) => raw.owner !== 'permissions')
    .map(([id, raw]): SettingSearchEntry => {
    const definition: BuiltinSettingDefinition = raw
    const options = definition.type === 'choice' ? definition.options : definition.suggestions ?? []
    const text = [definition.label, definition.group ?? '', definition.description ?? '', ...options.map((option) => option.label)]
    const address = formatHongbaoshuAddress({ kind: 'settings', section: definition.section, key: id })
    return {
      id, section: definition.section,
      label: [definition.group ? translate(definition.group) : '', translate(definition.label)].filter(Boolean).join(' · '),
      keywords: [...text, ...text.map((value) => translate(value)), ...(definition.aliases ?? []), ...options.map((option) => String(option.value)), id, address].join(' '),
      address,
    }
  })
  // Local identity is searchable in the UI, but is not part of the agent settings registry.
  for (const [id, source, aliases] of [
    ['account.localProfileAvatar', '头像', 'avatar photo'],
    ['account.localProfileName', '姓名', '显示名称 full name display name'],
    ['account.localProfileUsername', '用户名', 'username handle'],
    ['account.localProfileEmail', '绑定邮箱', '邮件地址 邮箱地址 email e-mail'],
    ['account.credits', '可用积分', '积分包 订阅积分 月结转 积分明细 下载账单 交易ID 交易 ID credits rollover statement transaction ID'],
  ] as const) {
    const address = formatHongbaoshuAddress({ kind: 'settings', section: 'profile', key: id })
    const label = translate(source)
    entries.push({ id, section: 'profile', label, address, keywords: [source, label, aliases, address].join(' ') })
  }
  for (const extension of extensions.filter((item) => item.enabled)) {
    const section = `ext:${extension.id}`
    for (const setting of extension.contributes.settings) {
      const address = formatHongbaoshuAddress({ kind: 'settings', section, key: setting.id })
      entries.push({
        id: setting.id, section, label: `${extension.name} · ${setting.label}`, address,
        keywords: [extension.name, setting.label, setting.description ?? '', setting.id, address,
          ...(setting.type === 'choice' ? setting.options.flatMap((option) => [option.label, option.value]) : []),
        ].join(' '),
      })
    }
  }
  entries.push({
    id: 'regex.rules',
    section: 'regex',
    label: translate('正则规则'),
    address: formatHongbaoshuAddress({ kind: 'settings', section: 'regex' }),
    keywords: [
      '正则规则',
      translate('正则规则'),
      'regex',
      '正则',
      '替换',
      '净化',
      '脱敏',
      '保管箱',
      '朗读净化',
      'TTS',
      'SillyTavern',
      '钩子过滤',
      'hongbaoshu://settings/regex',
    ].join(' '),
  })
  return entries
}
