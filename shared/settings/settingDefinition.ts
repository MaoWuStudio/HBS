// SPDX-License-Identifier: MPL-2.0
import type { ExtensionSettingContribution } from './settingContribution'

type WithoutId<T> = T extends { readonly id: string } ? Omit<T, 'id'> : never
export type SettingOption<T extends string | number = string | number> = Readonly<{ value: T; label: string }>
type StructuredSetting = Readonly<{
  type: 'theme' | 'entries' | 'json' | 'color'
  default: null | readonly never[]
  label: string
  description?: string
}>
export type BuiltinSettingDefinition = (WithoutId<ExtensionSettingContribution> | StructuredSetting | Readonly<{
  type: 'number' | 'string'; default: null; nullable: true; label: string; description?: string
}>) & Readonly<{
  section: 'appearance' | 'language' | 'voice' | 'conversation' | 'notify' | 'window' | 'profile' | 'search' | 'archive'
  group?: string
  scope: 'account' | 'device'
  agentAccess: 'never' | 'always_ask' | 'follow_mode'
  /** The owner remains responsible for persistence, validation, notifications and side effects. */
  owner: 'media-capture' | 'secretary' | 'product-bootstrap' | 'locale' | 'voice' | 'user-profile' | 'notifications' | 'file-icons' | 'reading-width' | 'chat-navigation' | 'model-selector' | 'command-layout' | 'interaction-preferences' | 'chat-turn-control' | 'instruction-prediction' | 'permissions' | 'archive' | 'config-readonly' | 'web-search' | 'terminal'
  aliases?: readonly string[]
  /** Suggested UI choices do not restrict strings/numbers accepted by the existing owner. */
  suggestions?: readonly SettingOption[]
  min?: number
  max?: number
  step?: number
  nullable?: boolean
}>
