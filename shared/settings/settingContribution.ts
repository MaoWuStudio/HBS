// SPDX-License-Identifier: MPL-2.0
/** Pure setting metadata shared by built-in catalogs and extension declarations. */
export type ExtensionSettingValue = string | number | boolean

interface ExtensionSettingBase {
  readonly id: string
  readonly label: string
  readonly description?: string
}

export type ExtensionSettingContribution = ExtensionSettingBase & (
  | Readonly<{ type: 'boolean'; default: boolean }>
  | Readonly<{ type: 'string'; default: string }>
  | Readonly<{ type: 'number'; default: number }>
  | Readonly<{
    type: 'choice'
    default: string
    options: readonly Readonly<{ value: string; label: string }>[]
  }>
)
