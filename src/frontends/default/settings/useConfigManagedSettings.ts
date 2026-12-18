// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { BUILTIN_SETTINGS, isAutoArchiveDays, readSettingPath, type BuiltinSettingDefinition } from '@shared/settings/settingsRegistry'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeFormBlockInput, PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import { settingsRead, useSettingsRead } from './settingsReads'
import type { TerminalLaunchOptions } from '@shared/terminal/terminalWorkbench'

type ManagedSection = 'window' | 'archive'

function managedSection(section: ManagedSection) {
  const keys = Object.entries(BUILTIN_SETTINGS).filter(([, raw]) => {
    const entry: BuiltinSettingDefinition = raw
    return entry.section === section && ['config-readonly', 'archive', 'terminal'].includes(entry.owner)
  }).map(([key]) => key)
  const read = settingsRead(async host => {
    const config = await host.loadConfig()
    return Object.fromEntries(keys.map(key => [
      key,
      readSettingPath(config, key.split('.')),
    ]))
  }, (host, invalidate) => host.onSettingsChanged?.(event => {
    if (event.keys.some(key => keys.includes(key))) invalidate()
  }))
  return { keys, read }
}

const managedSections = { window: managedSection('window'), archive: managedSection('archive') }

export function useConfigManagedSettings(section: ManagedSection, refreshEpoch = 0, shells: TerminalLaunchOptions['shells'] = []): readonly PrototypeFormBlockInput[] {
  const uiText = usePrototypeText()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState<string | null>(null)
  const { keys, read } = managedSections[section]
  const { value: snapshot, save } = useSettingsRead(read, setError, refreshEpoch)
  const loaded = Boolean(snapshot)
  const values = snapshot ?? {}
  const saveValue = (key: string, update: () => Promise<unknown>) => save(async () => {
    const value = await update()
    return { ...read.cache.peek('value'), [key]: value }
  })
  const rows = keys.map((key): PrototypeFormRowInput => {
    const entry: BuiltinSettingDefinition = BUILTIN_SETTINGS[key as keyof typeof BUILTIN_SETTINGS]
    const value = values[key]
    const base = { settingKey: key, label: uiText(entry.label), desc: uiText(entry.description ?? '') }
    if (key === 'terminalDefaultShell') {
      const id = typeof value === 'string' ? value : BUILTIN_SETTINGS.terminalDefaultShell.default
      const label = (shell: TerminalLaunchOptions['shells'][number]) => [uiText(shell.name), shell.version].filter(Boolean).join(' ')
      const options = [{ value: BUILTIN_SETTINGS.terminalDefaultShell.default, label: `${uiText('自动选择')}${shells[0] ? ` (${label(shells[0])})` : ''}` }, ...shells.map(shell => ({ value: shell.id, label: label(shell) }))]
      return { ...base, isSelect: true, locked: busy || !loaded,
        value: loaded ? options.find(option => option.value === id)?.label ?? `${id} · ${uiText('不可用')}` : uiText('正在读取…'),
        click: () => setMenu(menu === key ? null : key), ddOpen: menu === key && loaded, ddClose: () => setMenu(null),
        ddOptions: options.map(option => ({ name: option.label, active: option.value === id, live: true, click: () => {
          if (busy || !loaded) return
          setMenu(null); setBusy(true)
          void saveValue(key, () => window.workbench.terminalWorkbenchSetDefaultShell(option.value)).then(() => setError(''))
            .catch(failure => setError(String(failure))).finally(() => setBusy(false))
        } })),
      }
    }
    if (key === 'archiveSettings.autoArchiveDays') return { ...base, isInput: true, inputW: '140px', dval: value == null ? '' : String(value), ph: uiText('不自动归档'), locked: busy,
      blur: (event) => {
        const text = event.currentTarget.value.trim(), days = text ? Number(text) : null
        if (!isAutoArchiveDays(days)) { setError(uiText('请输入 1–3650 天，留空关闭自动归档。')); return }
        setBusy(true)
        void saveValue(key, async () => (await window.workbench.setArchiveSettings({ autoArchiveDays: days })).autoArchiveDays).then(() => setError(''))
          .catch((failure) => setError(String(failure))).finally(() => setBusy(false))
      } }
    const itemCount = value && typeof value === 'object' ? Object.keys(value).length : 0
    return {
      ...base,
      isRO: true,
      roValue: value == null ? uiText('未设置') : typeof value === 'object' ? uiText('{{count}} 项', { count: itemCount }) : String(value),
    }
  })
  return [{ ...(section === 'window' ? { title: uiText('集成终端') } : {}), isCard: true, rows }, ...(error ? [{ isNote: true as const, note: error, noteBg: 'var(--warning-soft)' }] : [])]
}
