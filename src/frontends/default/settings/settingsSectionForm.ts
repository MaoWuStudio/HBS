// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useEffect, useState, type ComponentProps } from 'react'
import { useReadingWidth } from '@/features/content/readingWidthPreferences'
import { useTheme } from '@/theme/ThemeProvider'
import { segList, type PrototypeFormBlockInput, type PrototypeFormRowInput, type PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import { BUILTIN_SETTINGS, type BuiltinSettingDefinition, type BuiltinSettingKey, type SettingOption } from '@shared/settings/settingsRegistry'
import type { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'

export interface SettingsSectionModel {
  blocks: readonly PrototypeFormBlockInput[]
  values?: PrototypeFormValues
  title?: string
  reset?: () => Promise<void> | void
  predictionModelPicker?: ComponentProps<typeof ConfiguredModelPicker> | null
  importDroppedSettingFile?: (file: File) => boolean
}

export function useSettingsSectionForm() {
  const uiText = usePrototypeText()
  const theme = useTheme()
  const readingWidth = useReadingWidth()
  const [error, setError] = useState<string | null>(null)
  const [menu, setMenu] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!menu) return
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [menu])
  const run = async (operation: () => Promise<unknown> | void) => {
    if (busy) return
    setBusy(true); setError(null)
    try { await operation() } catch (failure) { const message = failure instanceof Error ? failure.message : String(failure); setError(message) }
    finally { setBusy(false) }
  }
  const toggle = (label: string, on: boolean, click: () => void, desc = ''): PrototypeFormRowInput => ({ label, desc, isToggle: true, on, click, locked: busy })
  const dropdown = (label: string, value: string, choices: readonly { id: string; label: string }[], select: (id: string) => void, desc = '', localize = true): PrototypeFormRowInput => ({
    label: localize ? uiText(label) : label, value: localize && choices.some((choice) => choice.label === value) ? uiText(value) : value, desc: localize ? uiText(desc) : desc, isSelect: true, click: () => setMenu(menu === label ? null : label), ddClose: () => setMenu(null), ddOpen: menu === label,
    ddOptions: choices.map((choice) => ({ name: localize ? uiText(choice.label) : choice.label, active: choice.label === value, live: true, click: () => { setMenu(null); select(choice.id) } })),
  })
  const settingRow = (key: BuiltinSettingKey) => {
    const definition: BuiltinSettingDefinition = BUILTIN_SETTINGS[key]
    return { settingKey: key, label: uiText(definition.label), desc: uiText(definition.description ?? '') }
  }
  const settingToggle = (key: BuiltinSettingKey, on: boolean, click: () => void): PrototypeFormRowInput => ({ ...settingRow(key), isToggle: true, on, click, locked: busy })
  const settingDropdown = (
    key: BuiltinSettingKey,
    current: string,
    select: (value: string) => void,
    extraChoices?: readonly { id: string; label: string }[],
    fallbackDisplayLabel?: string,
  ): PrototypeFormRowInput => {
    const definition: BuiltinSettingDefinition = BUILTIN_SETTINGS[key]
    const options = definition.type === 'choice' ? definition.options : definition.suggestions ?? []
    const choices = [
      ...options.map((option) => ({ id: String(option.value), label: uiText(option.label) })),
      ...(extraChoices ?? []),
    ]
    return { ...dropdown(uiText(definition.label), choices.find((option) => option.id === current)?.label ?? fallbackDisplayLabel ?? current,
      choices, select, uiText(definition.description ?? ''), false), settingKey: key }
  }
  const settingSegments = <Value extends string | number>(options: readonly SettingOption<Value>[], current: Value, select: (value: Value) => void, translate = uiText) => (
    segList(options.map((option) => String(option.value)), String(current), (value) => {
      const selected = options.find((option) => String(option.value) === value)
      if (selected) select(selected.value)
    }, (value) => translate(options.find((option) => String(option.value) === value)!.label))
  )
  return { theme, readingWidth, uiText, error, setError, menu, setMenu, busy, run, toggle, dropdown, settingRow, settingToggle, settingDropdown, settingSegments }
}

export type SettingsSectionForm = ReturnType<typeof useSettingsSectionForm>
